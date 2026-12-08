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

/**
 * counts without a tokenizer: high on purpose, so a meeting is split into parts rather than cut off. By bytes, since
 * writing outside the Latin alphabet takes about a token a character
 */
const estimate = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
const TOKENIZE_AT_ONCE = 8
/**
 * Whether the model thinks before it answers is its server's business (a llama-server's --reasoning flags). So every answer gets this many tokens on top to think in, the context counts
 * as that much smaller, and the thoughts themselves are never shown or kept.
 */
const THINKING_ROOM = 4096
/**
 * And it is asked to think no longer than this (a llama-server's thinking_budget_tokens): left alone, a model reading
 * a long meeting can spend the whole room and more on thoughts and write no notes. A limit of none at all is not
 * asked for: that breaks some models' templates.
 */
const THINKING_BUDGET = 2048
/** a server that says nothing for this long has stopped: a slow model reading a long meeting takes minutes, not this */
const STALL_MS = 10 * 60_000
const TOKENIZE_STALL_MS = 15_000

const TAGS = ['<think>', '</think>', '<thinking>', '</thinking>']
/**
 * The answer without what is not the answer: thinking blocks wherever they are (also one closed without being opened,
 * which a template that opens it itself leaves behind, and one still open at the end), and control tokens like
 * <|end_message|>. A last piece that may still turn into either is held back until more arrives.
 */
export function withoutThoughts(raw: string, done = false): string {
  let s = raw.replace(/<(think|thinking)>[\s\S]*?<\/\1>/g, '')
  const orphan = s.search(/<\/think(ing)?>/)
  if (orphan !== -1) s = s.slice(orphan).replace(/^<\/think(ing)?>/, '')
  s = s.replace(/<\/think(ing)?>/g, '')
  const open = s.search(/<think(ing)?>/)
  if (open !== -1) s = s.slice(0, open)
  s = s.replace(/<\|[^|<>\n]{0,80}\|>/g, '')
  if (!done) {
    const tail = s.lastIndexOf('<')
    if (tail !== -1 && s.length - tail <= 82) {
      const rest = s.slice(tail)
      if (TAGS.some((t) => t.startsWith(rest)) || /^<\|[^|<>\n]*\|?$/.test(rest)) s = s.slice(0, tail)
    }
  }
  // never blank at the start, whatever was taken out before it: what is passed on stays the start of what follows
  return s.replace(/^\s+/, '')
}

export function createExternalModel(o: { /** the saved address ('' when none) */ url: () => string; fetch?: typeof fetch; /** how long it may take to say it is there */ timeoutMs?: number; /** how long it may say nothing while writing */ stallMs?: number }) {
  // a redirect is never followed: whatever answers on that port must not pass meeting text on to another computer
  const get: typeof fetch = (url, init) => (o.fetch ?? fetch)(url, { ...init, redirect: 'error' })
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
      const contextSize = Math.max(2048, (await contextOf(base, signal)) - THINKING_ROOM)
      let tokenizes = true
      const countOne = async (text: string): Promise<number> => {
        if (!text) return 0
        if (tokenizes) {
          try {
            const r = await get(`${base}/tokenize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }), signal: AbortSignal.any([AbortSignal.timeout(Math.min(o.stallMs ?? TOKENIZE_STALL_MS, TOKENIZE_STALL_MS)), ...(signal ? [signal] : [])]) })
            const tokens = r.ok ? ((await r.json()) as { tokens?: unknown }).tokens : undefined
            if (Array.isArray(tokens)) return tokens.length
          } catch { signal?.throwIfAborted() }
          tokenizes = false
        }
        return estimate(text)
      }
      let standardOnly = false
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
          signal?.throwIfAborted()
          const messages = [...(opts?.before ?? []).map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })), { role: 'user', content: prompt }]
          // ours stops it when it goes quiet; the job's when the job is cancelled
          const stalled = new AbortController()
          const quiet = () => setTimeout(() => stalled.abort(), o.stallMs ?? STALL_MS)
          let timer = quiet()
          const wrap = (e: unknown): never => {
            signal?.throwIfAborted()
            throw stalled.signal.aborted ? new Error('the summary model server went quiet') : e
          }
          try {
            const ask = (limit: boolean) => get(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])]),
              body: JSON.stringify({ model: id, messages, stream: true, ...(limit ? { thinking_budget_tokens: THINKING_BUDGET } : {}), ...(opts?.maxTokens ? { max_tokens: opts.maxTokens + THINKING_ROOM } : {}), ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}) }) }).catch(wrap)
            let r = await ask(!standardOnly)
            // a server that refuses the one field of ours that is not standard gets only the standard ones from then on
            if (r.status === 400 && !standardOnly) { standardOnly = true; await r.body?.cancel().catch(() => {}); r = await ask(false) }
            if (!r.ok || !r.body) throw new Error(`the summary model server answered ${r.status}`)
            /** the answer as the server sent it, and what of it was passed on (always the start of the answer as it is known so far) */
            let raw = '', shown = ''
            const take = (text: string) => {
              raw += text
              const clean = withoutThoughts(raw)
              // thinking found only after some of it was passed on (closed without being opened): nothing more is shown, the answer kept is right
              if (!clean.startsWith(shown)) return
              const more = clean.slice(shown.length)
              if (more) { shown = clean; onToken(more) }
            }
            const reader = r.body.getReader(), decoder = new TextDecoder()
            let buffer = ''
            const line = (l: string) => {
              if (!l.startsWith('data:')) return
              const data = l.slice(5).trim()
              if (!data || data === '[DONE]') return
              let event: { choices?: Array<{ delta?: { content?: unknown } }>; error?: { message?: unknown } }
              try { event = JSON.parse(data) } catch { return }
              if (event.error) throw new Error(`the summary model server failed: ${String(event.error.message ?? 'unknown error')}`)
              const text = event.choices?.[0]?.delta?.content
              if (typeof text === 'string' && text) take(text)
            }
            for (;;) {
              const { done, value } = await reader.read().catch(wrap)
              if (done) break
              clearTimeout(timer); timer = quiet()
              buffer += decoder.decode(value, { stream: true })
              let at: number
              while ((at = buffer.indexOf('\n')) !== -1) { line(buffer.slice(0, at).replace(/\r$/, '')); buffer = buffer.slice(at + 1) }
            }
            line(buffer)
            signal?.throwIfAborted()
            const answer = withoutThoughts(raw, true)
            // all thought, a template that broke, an answer that was no stream: Yogurt's own model writes instead
            if (!answer.trim()) throw new Error('the summary model server wrote nothing')
            if (answer.startsWith(shown) && answer.length > shown.length) onToken(answer.slice(shown.length))
            return answer
          } finally { clearTimeout(timer) }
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
