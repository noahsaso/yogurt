import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createExternalModel, modelLabel } from '../src/main/notes/external'
import { cleanSummaryServer } from '../src/shared/summaryServer'

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>
const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r) }))) })

/** a stand-in model server on a free port of this computer; seen: every request it got */
async function serve(routes: Record<string, Handler>) {
  const seen: Array<{ path: string; body: string }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ path: req.url ?? '', body })
      const route = routes[req.url ?? '']
      if (!route) { res.writeHead(404).end('{}'); return }
      void route(req, res, body)
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}
const json = (v: unknown): Handler => (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v)) }
const delta = (d: object) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`
const stream = (...events: string[]): Handler => (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const e of events) res.write(e)
  res.end('data: [DONE]\n\n')
}
const models = json({ data: [{ id: '/Users/x/models/Inkling-2-Mini-IQ4_NL.gguf' }] })
const llamaServer = (chat: Handler) => serve({
  '/v1/models': models,
  '/props': json({ default_generation_settings: { n_ctx: 65536 } }),
  '/tokenize': (_req, res, body) => { const words = String(JSON.parse(body).content).split(/\s+/).filter(Boolean); res.writeHead(200).end(JSON.stringify({ tokens: words.map((_w, i) => i) })) },
  '/v1/chat/completions': chat,
})

describe('cleanSummaryServer', () => {
  it('keeps only an address on this computer, as its origin', () => {
    expect(cleanSummaryServer(7)).toBeUndefined()
    expect(cleanSummaryServer('')).toBe('')
    expect(cleanSummaryServer('  ')).toBe('')
    expect(cleanSummaryServer('http://127.0.0.1:8082/v1/')).toBe('http://127.0.0.1:8082')
    expect(cleanSummaryServer(' localhost:8082 ')).toBe('http://localhost:8082')
    expect(cleanSummaryServer('http://[::1]:9000')).toBe('http://[::1]:9000')
    for (const bad of ['https://127.0.0.1:8082', 'http://192.168.1.5:8082', 'http://example.com:80', 'http://127.0.0.1', 'http://127.0.0.1.evil.com:8082', 'http://user:pw@127.0.0.1:8082', 'file:///x', 'nonsense']) {
      expect(cleanSummaryServer(bad), bad).toBeNull()
    }
  })
  it('names a model by its file, without the folder or .gguf', () => {
    expect(modelLabel('/x/Inkling-2-Mini-IQ4_NL.gguf')).toBe('Inkling-2-Mini-IQ4_NL')
    expect(modelLabel('mlx-community/Qwen3.8-27B-4bit')).toBe('Qwen3.8-27B-4bit')
    expect(modelLabel('')).toBe('')
  })
})

describe('createExternalModel', () => {
  it('talks to a llama-server: its name, context, token counts and a streamed answer', async () => {
    const s = await llamaServer(stream(delta({ role: 'assistant' }), delta({ reasoning_content: 'Let me think.' }), delta({ content: '## Plan\n' }), delta({ content: '- Ship Tuesday.' })))
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect(llm).toMatchObject({ name: 'Inkling-2-Mini-IQ4_NL', external: true, contextSize: 65536 })
    expect(llm.readAhead).toBeUndefined()
    expect(llm.agent).toBeUndefined()
    expect(await llm.count(['a b c', ''])).toEqual([3, 0])
    const tokens: string[] = []
    const answer = await llm.chat('Write the notes.', (t) => tokens.push(t), { maxTokens: 50, temperature: 0.2, before: ['Earlier prompt', 'Earlier answer'] })
    expect(answer).toBe('## Plan\n- Ship Tuesday.')
    expect(tokens.join('')).toBe(answer)
    const sent = JSON.parse(s.seen.find((r) => r.path === '/v1/chat/completions')!.body)
    expect(sent).toMatchObject({ stream: true, max_tokens: 50, temperature: 0.2, messages: [
      { role: 'user', content: 'Earlier prompt' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'Write the notes.' }] })
  })
  it('drops a thinking block written into the answer itself, also when it comes in pieces', async () => {
    const s = await llamaServer(stream(delta({ content: '<thi' }), delta({ content: 'nk>\nthey want notes' }), delta({ content: '</think>\n\n## Plan' }), delta({ content: '\n- Ship.' })))
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    const tokens: string[] = []
    expect(await llm.chat('Write.', (t) => tokens.push(t))).toBe('## Plan\n- Ship.')
    expect(tokens.join('')).toBe('## Plan\n- Ship.')
  })
  it('keeps an answer that merely starts with "<"', async () => {
    const s = await llamaServer(stream(delta({ content: '<' }), delta({ content: 'b>bold</b>' })))
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect(await llm.chat('Write.', () => {})).toBe('<b>bold</b>')
  })
  it('asks for the answer without thinking first, as Yogurt\'s own model writes (thinking would use up the room for the answer)', async () => {
    const s = await llamaServer(stream(delta({ content: 'ok' })))
    await (await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', () => {}, { maxTokens: 50 })
    expect(JSON.parse(s.seen.find((r) => r.path === '/v1/chat/completions')!.body)).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, thinking_budget_tokens: 0 })
  })
  it('asks again the plain way when a server refuses the request for no thinking', async () => {
    const s = await llamaServer((_req, res, body) => {
      if ('chat_template_kwargs' in JSON.parse(body) || 'thinking_budget_tokens' in JSON.parse(body)) { res.writeHead(400).end('{"error":{"message":"unknown field"}}'); return }
      return stream(delta({ content: 'plain answer' }))(_req, res, body)
    })
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect(await llm.chat('Write.', () => {}, { maxTokens: 50 })).toBe('plain answer')
    // and it remembers: the next request goes the plain way at once
    expect(await llm.chat('Write.', () => {}, { maxTokens: 50 })).toBe('plain answer')
    expect(s.seen.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(3)
  })
  it('gives a model that thinks anyway room to finish thinking: an answer that was all thought is asked for once more', async () => {
    const s = await llamaServer((_req, res, body) => {
      const max = JSON.parse(body).max_tokens
      return max <= 50 ? stream(delta({ reasoning_content: 'thinking, thinking' }), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`)(_req, res, body)
        : stream(delta({ reasoning_content: 'thinking' }), delta({ content: '## Plan' }))(_req, res, body)
    })
    const tokens: string[] = []
    expect(await (await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', (t) => tokens.push(t), { maxTokens: 50 })).toBe('## Plan')
    expect(tokens).toEqual(['## Plan'])
    const sent = s.seen.filter((r) => r.path === '/v1/chat/completions').map((r) => JSON.parse(r.body).max_tokens)
    expect(sent).toEqual([50, 50 + 4096])
  })
  it('an answer that is empty for another reason is not asked for again', async () => {
    const s = await llamaServer(stream(delta({ role: 'assistant' })))
    expect(await (await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', () => {}, { maxTokens: 50 })).toBe('')
    expect(s.seen.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(1)
  })
  it('works with a server that has no /props or /tokenize: the usual context, counts estimated high', async () => {
    const s = await serve({ '/v1/models': json({ data: [{ id: 'mlx-community/Qwen3.8-27B-4bit' }] }), '/v1/chat/completions': stream(delta({ content: 'ok' })) })
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect(llm).toMatchObject({ name: 'Qwen3.8-27B-4bit', contextSize: 32768 })
    expect(await llm.count(['abcdef', 'abcdefg', ''])).toEqual([2, 3, 0])
    expect(await llm.chat('Hi', () => {})).toBe('ok')
  })
  it('is not there when nothing listens, and asks nothing when no address is set', async () => {
    const s = await serve({})
    const url = s.url
    await new Promise((r) => servers[0].close(r))
    const gone = createExternalModel({ url: () => url, timeoutMs: 300 })
    expect(await gone.connect()).toBeUndefined()
    expect(await gone.check()).toEqual({})
    const t = await serve({ '/v1/models': models })
    const unset = createExternalModel({ url: () => '' })
    expect(await unset.connect()).toBeUndefined()
    expect(await unset.check()).toEqual({})
    expect(t.seen).toEqual([])
    expect(await createExternalModel({ url: () => t.url }).check()).toEqual({ model: 'Inkling-2-Mini-IQ4_NL' })
  })
  it('is not there when the server is slow to say which model it has', async () => {
    const s = await serve({ '/v1/models': () => {} })
    expect(await createExternalModel({ url: () => s.url, timeoutMs: 100 }).connect()).toBeUndefined()
  })
  it('stops the request when the job is cancelled', async () => {
    let closed!: () => void
    const gone = new Promise<void>((r) => { closed = r })
    const s = await llamaServer((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(delta({ content: 'One' })); req.socket.on('close', closed) })
    const abort = new AbortController()
    // the job's signal, given once: everything this model does for the job stops with it
    const llm = (await createExternalModel({ url: () => s.url }).connect(abort.signal))!
    const tokens: string[] = []
    const answer = llm.chat('Write.', (t) => { tokens.push(t); abort.abort() })
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' })
    await gone
    expect(tokens).toEqual(['One'])
  })
  it('fails plainly when the server answers with an error or stops halfway', async () => {
    const bad = await llamaServer((_req, res) => { res.writeHead(500).end('{"error":{"message":"boom"}}') })
    await expect((await createExternalModel({ url: () => bad.url }).connect())!.chat('Write.', () => {})).rejects.toThrow(/500/)
    const cut = await llamaServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(delta({ content: 'Half' })); setTimeout(() => res.destroy(), 10) })
    const err = await (await createExternalModel({ url: () => cut.url }).connect())!.chat('Write.', () => {}).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).not.toBe('AbortError')
  })
})
