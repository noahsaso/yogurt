import { spawn } from 'node:child_process'
import { CONTEXT } from '../../shared/engine-protocol'
import { cleanSummaryServer } from '../../shared/summaryServer'
import type { Llm } from './enhance'

/**
 * A model server on this computer (llama.cpp's llama-server, or anything that speaks the same chat API) as the model
 * that writes summaries: the person starts it themselves, with whatever model they like. Only what every such server
 * has is needed (/v1/models, /v1/chat/completions); a llama-server also says its context size and counts tokens exactly.
 */

/** "/x/Inkling-2-Mini-IQ4_NL.gguf" → "Inkling-2-Mini-IQ4_NL": what a summary says it was written by */
export const modelLabel = (id: string): string => {
  const parts = id.split(/[\\/]/).filter(Boolean)
  const last = (parts.pop() ?? '').replace(/\.gguf$/i, '').trim()
  // a folder named only for how the model is packed ("4-bit", "Q4_K_M") says nothing without the one it is in
  const above = parts.pop()?.trim()
  return above && /^(\d+-?bit|q\d\w*|f16|bf16|fp16)$/i.test(last) ? `${above} ${last}` : last
}

/**
 * Runs a command of the person's in their own shell (as a login shell on a Mac or Linux, so it finds what their
 * terminal finds). done: when it has ended, however it ended; kill: for one still running.
 */
export function runCommand(command: string): { done: Promise<void>; kill(): void } {
  const child = process.platform === 'win32'
    ? spawn(command, { shell: true, stdio: 'ignore', windowsHide: true })
    : spawn(process.env.SHELL || '/bin/sh', ['-lc', command], { stdio: 'ignore' })
  const done = new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', (e) => { console.error('a summary model server command did not run', e); resolve() }) })
  return { done, kill: () => { try { child.kill() } catch { /* gone already */ } } }
}

/**
 * counts without a tokenizer: high on purpose, so a meeting is split into parts rather than cut off. By bytes, since
 * writing outside the Latin alphabet takes about a token a character
 */
const estimate = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
const TOKENIZE_AT_ONCE = 8
/**
 * Whether and how long the model thinks before it answers is its server's business (a llama-server's --reasoning-budget):
 * a limit sent with the request replaces the one its owner set, and some servers do not keep to it. So every answer gets this many tokens on top to think in, the context counts
 * as that much smaller, and the thoughts themselves are never shown or kept.
 */
const THINKING_ROOM = 4096
/** a server that says nothing for this long has stopped: a slow model reading a long meeting takes minutes, not this */
const STALL_MS = 10 * 60_000
const TOKENIZE_STALL_MS = 15_000
/** a model of tens of gigabytes takes a while to load */
const START_WAIT_MS = 5 * 60_000
/** long enough for the title that follows a summary and for the next summary waiting, short enough not to hold the memory */
const IDLE_MS = 60_000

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

export function createExternalModel(o: { /** the saved address ('' when none) */ url: () => string; fetch?: typeof fetch; /** how long it may take to say it is there */ timeoutMs?: number; /** how long it may say nothing while writing */ stallMs?: number
  /** the person's commands that start the server when a summary needs it and stop it after ('' for one not set) */
  commands?: () => { start: string; stop: string }; run?: typeof runCommand
  /** how long a started server may take to answer, how often it is asked, and how long after the last use it is stopped */
  startWaitMs?: number; pollMs?: number; idleMs?: number }) {
  // a redirect is never followed: whatever answers on that port must not pass meeting text on to another computer
  const get: typeof fetch = (url, init) => (o.fetch ?? fetch)(url, { ...init, redirect: 'error' })
  const address = () => cleanSummaryServer(o.url()) || ''

  const commands = () => o.commands?.() ?? { start: '', stop: '' }
  const run = o.run ?? runCommand
  /** a server Yogurt started itself (never one that was running already): it is stopped again when nothing has used it for a while */
  let started: { kill(): void } | undefined
  let using = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  let stopping: Promise<void> = Promise.resolve()
  const stop = () => {
    clearTimeout(idle); idle = undefined
    if (!started) return
    started.kill(); started = undefined
    const { stop: command } = commands()
    if (command) { console.log('NOTES stopping the summary model server'); stopping = run(command).done }
  }
  /** f uses the server: it is not stopped meanwhile, and the wait to stop it starts over after */
  const use = async <T>(f: () => Promise<T>): Promise<T> => {
    using++; clearTimeout(idle); idle = undefined
    try { return await f() } finally { if (--using === 0 && started) idle = setTimeout(stop, o.idleMs ?? IDLE_MS) }
  }
  /** runs the start command and waits for the server to answer; undefined (and stopped again) when it does not in time */
  const start = async (base: string, signal?: AbortSignal): Promise<string | undefined> => {
    const { start: command } = commands()
    if (!command) return undefined
    await stopping
    console.log('NOTES starting the summary model server')
    started = run(command)
    const until = Date.now() + (o.startWaitMs ?? START_WAIT_MS)
    while (Date.now() < until) {
      const id = await modelOf(base, signal)
      if (id) return id
      await new Promise((r) => setTimeout(r, o.pollMs ?? 1000))
      signal?.throwIfAborted()
    }
    console.warn('NOTES the summary model server did not answer after its start command')
    stop()
    return undefined
  }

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
    connect(signal?: AbortSignal): Promise<Llm | undefined> { return use(async () => {
      const base = address()
      if (!base) return undefined
      const id = (await modelOf(base, signal)) ?? (await start(base, signal))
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
      return {
        name: modelLabel(id), external: true, contextSize,
        count: (texts) => use(async () => {
          const out = new Array<number>(texts.length)
          let next = 0
          const worker = async () => { while (next < texts.length) { const i = next++; out[i] = await countOne(texts[i]) } }
          await Promise.all(Array.from({ length: Math.min(TOKENIZE_AT_ONCE, texts.length) }, worker))
          return out
        }),
        chat: (prompt, onToken, opts) => use(async () => {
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
            const r = await get(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])]),
              body: JSON.stringify({ model: id, messages, stream: true, ...(opts?.maxTokens ? { max_tokens: opts.maxTokens + THINKING_ROOM } : {}), ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}) }) }).catch(wrap)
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
        }),
      }
    }) },
    /** for Settings: the model there now; none answers: {}, or starts when Yogurt will start it for a summary. Never starts it */
    async check(): Promise<{ model?: string; starts?: true }> {
      const base = address()
      const id = base ? await modelOf(base) : undefined
      return id ? { model: modelLabel(id) } : base && commands().start ? { starts: true } : {}
    },
    /** Yogurt quits: a server it started does not stay behind */
    shutdown: stop,
  }
}
export type ExternalModel = ReturnType<typeof createExternalModel>
