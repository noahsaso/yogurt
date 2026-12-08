import { CONTEXT } from '../../shared/engine-protocol'
import { cleanSummaryServer } from '../../shared/summaryServer'
import type { Llm } from './enhance'

/**
 * A model server on this computer (llama.cpp's llama-server, or anything that speaks the same chat API) as the model
 * that writes summaries: the person starts it themselves, with whatever model they like. Only what every such server
 * has is needed (/v1/models, /v1/chat/completions); a llama-server also says its context size and counts tokens exactly.
 */

/** "/x/Inkling-2-Mini-IQ4_NL.gguf" → "Inkling-2-Mini-IQ4_NL": what a summary says it was written by */
export const modelLabel = (id: string): string => (id.split(/[\\/]/).pop() ?? '').replace(/\.gguf$/i, '').trim()

/** counts without a tokenizer: high on purpose, so a meeting is split into parts rather than cut off */
const estimate = (text: string) => Math.ceil(text.length / 3)
const TOKENIZE_AT_ONCE = 8
const THINK = '<think>'
/**
 * Summaries are written straight away, as Yogurt's own model writes them: a model that thinks first spends the room
 * for the answer on thoughts nobody reads. Two spellings, for a llama-server's chat templates and its own budget.
 */
const NO_THINKING = { chat_template_kwargs: { enable_thinking: false }, thinking_budget_tokens: 0 }
/** extra tokens for a model that thinks whatever it is told */
const THINKING_ROOM = 4096

export function createExternalModel(o: { /** the saved address ('' when none) */ url: () => string; fetch?: typeof fetch; /** how long it may take to say it is there */ timeoutMs?: number }) {
  const get = o.fetch ?? fetch
  const address = () => cleanSummaryServer(o.url()) || ''

  /** the model it has loaded, when it answers in time */
  const modelOf = async (base: string, signal?: AbortSignal): Promise<string | undefined> => {
    try {
      const r = await get(`${base}/v1/models`, { signal: AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? 1500), ...(signal ? [signal] : [])]) })
      if (!r.ok) return undefined
      const id = ((await r.json()) as { data?: Array<{ id?: unknown }> }).data?.[0]?.id
      return typeof id === 'string' && id ? id : undefined
    } catch { signal?.throwIfAborted(); return undefined }
  }

  /** a llama-server says how much it reads at once; any other server gets what Yogurt's own model has */
  const contextOf = async (base: string, signal?: AbortSignal): Promise<number> => {
    try {
      const r = await get(`${base}/props`, { signal: AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? 1500), ...(signal ? [signal] : [])]) })
      const n = r.ok ? ((await r.json()) as { default_generation_settings?: { n_ctx?: unknown } }).default_generation_settings?.n_ctx : undefined
      return typeof n === 'number' && n >= 2048 ? Math.floor(n) : CONTEXT
    } catch { signal?.throwIfAborted(); return CONTEXT }
  }

  return {
    /** signal: the job's; everything the model does for it stops with it. undefined: no address, or nothing answers there */
    async connect(signal?: AbortSignal): Promise<Llm | undefined> {
      const base = address()
      if (!base) return undefined
      const id = await modelOf(base, signal)
      if (!id) return undefined
      const contextSize = await contextOf(base, signal)
      let tokenizes = true
      /** the server refused our extra fields: only the standard ones from then on */
      let plain = false
      const countOne = async (text: string): Promise<number> => {
        if (!text) return 0
        if (tokenizes) {
          try {
            const r = await get(`${base}/tokenize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }), signal })
            const tokens = r.ok ? ((await r.json()) as { tokens?: unknown }).tokens : undefined
            if (Array.isArray(tokens)) return tokens.length
          } catch { signal?.throwIfAborted() }
          tokenizes = false
        }
        return estimate(text)
      }
      return {
        name: modelLabel(id), external: true, contextSize,
        async count(texts) {
          const out = new Array<number>(texts.length)
          let next = 0
          const worker = async () => { while (next < texts.length) { const i = next++; out[i] = await countOne(texts[i]) } }
          await Promise.all(Array.from({ length: Math.min(TOKENIZE_AT_ONCE, texts.length) }, worker))
          return out
        },
        async chat(prompt, onToken, opts) {
          const messages = [...(opts?.before ?? []).map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })), { role: 'user', content: prompt }]
          /** one request: what it answered, and whether it thought (thinking is never shown or kept) */
          const ask = async (maxTokens: number | undefined): Promise<{ answer: string; thought: boolean }> => {
            signal?.throwIfAborted()
            const body = { model: id, messages, stream: true, ...(maxTokens ? { max_tokens: maxTokens } : {}), ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}), ...(plain ? {} : NO_THINKING) }
            const r = await get(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal, body: JSON.stringify(body) })
            // a server that takes only the standard fields: asked again without ours, and from then on
            if (r.status === 400 && !plain) { plain = true; await r.body?.cancel().catch(() => {}); return ask(maxTokens) }
            if (!r.ok || !r.body) throw new Error(`the summary model server answered ${r.status}`)
            let answer = '', thought = false
            /** the start of the answer, held back until it is clear whether it opens with a thinking block */
            let held: string | null = ''
            const take = (text: string) => {
              if (held === null) { answer += text; onToken(text); return }
              held += text
              const start = held.trimStart()
              if (THINK.startsWith(start.slice(0, THINK.length)) && start.length < THINK.length) return
              if (start.startsWith(THINK)) {
                thought = true
                const end = start.indexOf('</think>')
                if (end === -1) return
                const rest = start.slice(end + '</think>'.length).trimStart()
                held = null
                if (rest) { answer += rest; onToken(rest) }
                return
              }
              const all = held
              held = null
              answer += all; onToken(all)
            }
            const reader = r.body.getReader(), decoder = new TextDecoder()
            let buffer = ''
            const line = (l: string) => {
              if (!l.startsWith('data:')) return
              const data = l.slice(5).trim()
              if (!data || data === '[DONE]') return
              let event: { choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown } }>; error?: { message?: unknown } }
              try { event = JSON.parse(data) } catch { return }
              if (event.error) throw new Error(`the summary model server failed: ${String(event.error.message ?? 'unknown error')}`)
              const d = event.choices?.[0]?.delta
              if (typeof d?.reasoning_content === 'string' && d.reasoning_content) thought = true
              if (typeof d?.content === 'string' && d.content) take(d.content)
            }
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              let at: number
              while ((at = buffer.indexOf('\n')) !== -1) { line(buffer.slice(0, at).replace(/\r$/, '')); buffer = buffer.slice(at + 1) }
            }
            line(buffer)
            signal?.throwIfAborted()
            // an answer that only looked like the start of a thinking block is kept; one that stopped inside it says nothing
            if (held && !held.trimStart().startsWith(THINK)) { const all = held; held = null; answer += all; onToken(all) }
            return { answer, thought }
          }
          const first = await ask(opts?.maxTokens)
          // it thought all the same and the room for the answer went to that: once more, with room to finish thinking
          if (!first.answer && first.thought && opts?.maxTokens) return (await ask(opts.maxTokens + THINKING_ROOM)).answer
          return first.answer
        },
      }
    },
    /** for Settings: the model there now ({}: none answers) */
    async check(): Promise<{ model?: string }> {
      const base = address()
      const id = base ? await modelOf(base) : undefined
      return id ? { model: modelLabel(id) } : {}
    },
  }
}
export type ExternalModel = ReturnType<typeof createExternalModel>
