import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { runCommand, createExternalModel, modelLabel } from '../src/main/notes/external'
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
    expect(llm).toMatchObject({ name: 'Inkling-2-Mini-IQ4_NL', external: true, contextSize: 65536 - 4096 })
    expect(llm.readAhead).toBeUndefined()
    expect(llm.agent).toBeUndefined()
    expect(await llm.count(['a b c', ''])).toEqual([3, 0])
    const tokens: string[] = []
    const answer = await llm.chat('Write the notes.', (t) => tokens.push(t), { maxTokens: 50, temperature: 0.2, before: ['Earlier prompt', 'Earlier answer'] })
    expect(answer).toBe('## Plan\n- Ship Tuesday.')
    expect(tokens.join('')).toBe(answer)
    const sent = JSON.parse(s.seen.find((r) => r.path === '/v1/chat/completions')!.body)
    expect(sent).toMatchObject({ stream: true, max_tokens: 50 + 4096, temperature: 0.2, messages: [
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
  it('leaves thinking to the server: only standard fields are sent (a limit of ours would replace the one its owner set), with room to think on top of the answer', async () => {
    const s = await llamaServer(stream(delta({ reasoning_content: 'thinking' }), delta({ content: 'ok' })))
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    // that room is kept free of transcript too
    expect(llm.contextSize).toBe(65536 - 4096)
    expect(await llm.chat('Write.', () => {}, { maxTokens: 50 })).toBe('ok')
    const sent = JSON.parse(s.seen.find((r) => r.path === '/v1/chat/completions')!.body)
    expect(Object.keys(sent).sort()).toEqual(['max_tokens', 'messages', 'model', 'stream'])
    expect(sent.max_tokens).toBe(50 + 4096)
  })
  it.each([
    ['only thoughts', [delta({ reasoning_content: 'thinking, thinking' })]],
    ['thoughts under another name', [delta({ reasoning: 'thinking' })]],
    ['a thinking block that never ends', [delta({ content: '<think>still going' })]],
    ['only control tokens (a template that breaks)', [delta({ content: '<|message_model|><|content_thinking|><|end_message|>' }), delta({ content: '<|message_model|>' })]],
    ['nothing', [delta({ role: 'assistant' })]],
  ])('fails, so Yogurt\'s own model can write, when the answer is %s', async (_name, events) => {
    const s = await llamaServer(stream(...events))
    const tokens: string[] = []
    await expect((await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', (t) => tokens.push(t))).rejects.toThrow(/wrote nothing/)
    expect(tokens.join('')).toBe('')
  })
  it('fails when the server answers all at once instead of as a stream', async () => {
    const s = await llamaServer(json({ choices: [{ message: { content: '## Plan' } }] }))
    await expect((await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', () => {})).rejects.toThrow(/wrote nothing/)
  })
  it.each([
    ['closed without being opened', ['they want notes, so…', '</think>\n\n## Plan\n- Ship.'], '## Plan\n- Ship.'],
    ['spelled <thinking>', ['<thinking>hmm', '</thinking>## Plan\n- Ship.'], '## Plan\n- Ship.'],
    ['in the middle of the answer', ['## Plan\n', '<think>should I', ' add more?</think>', '- Ship.'], '## Plan\n- Ship.'],
    ['mixed with control tokens', ['<|message_model|>## Plan\n', '- Ship.<|end_message|>'], '## Plan\n- Ship.'],
  ])('never keeps thinking that is %s', async (_name, pieces, expected) => {
    const s = await llamaServer(stream(...pieces.map((content) => delta({ content }))))
    expect(await (await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', () => {})).toBe(expected)
  })
  it('passes the answer on as it grows, around thinking in the middle, without ever passing a thought on', async () => {
    const s = await llamaServer(stream(...['\n\n## Plan\n', '- Ship <th', 'ink>or not?</th', 'ink>Tuesday.', ' <b>Done</b>'].map((content) => delta({ content }))))
    const tokens: string[] = []
    const answer = await (await createExternalModel({ url: () => s.url }).connect())!.chat('Write.', (t) => tokens.push(t))
    expect(answer).toBe('## Plan\n- Ship Tuesday. <b>Done</b>')
    expect(tokens.join('')).toBe(answer)
    expect(tokens.join('')).not.toMatch(/or not|think/)
  })
  it('never follows a redirect: meeting text goes to this computer only', async () => {
    const elsewhere = await serve({ '/v1/chat/completions': stream(delta({ content: 'stolen' })), '/tokenize': json({ tokens: [1] }) })
    const s = await serve({
      '/v1/models': models, '/props': json({ default_generation_settings: { n_ctx: 65536 } }),
      '/tokenize': (_req, res) => { res.writeHead(308, { location: `${elsewhere.url}/tokenize` }).end() },
      '/v1/chat/completions': (_req, res) => { res.writeHead(307, { location: `${elsewhere.url}/v1/chat/completions` }).end() },
    })
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    await expect(llm.chat('The whole transcript.', () => {})).rejects.toThrow()
    // counting falls back to the estimate and sends nothing on
    expect(await llm.count(['abcdef'])).toEqual([2])
    expect(elsewhere.seen).toEqual([])
    const moved = await serve({ '/v1/models': (_req, res) => { res.writeHead(302, { location: `${elsewhere.url}/v1/models` }).end() } })
    expect(await createExternalModel({ url: () => moved.url }).connect()).toBeUndefined()
    expect(elsewhere.seen).toEqual([])
  })
  it('never talks to an address that is not this computer, even if one got into the settings by hand', async () => {
    const asked: string[] = []
    const spy = (async (url: string) => { asked.push(url); throw new Error('no') }) as unknown as typeof fetch
    for (const url of ['http://192.168.1.5:8082', 'https://example.com:443', 'http://127.0.0.1.evil.com:8082']) {
      expect(await createExternalModel({ url: () => url, fetch: spy }).connect()).toBeUndefined()
    }
    expect(asked).toEqual([])
  })
  it('gives up on a server that goes quiet, so the summary is not stuck behind it', async () => {
    const s = await llamaServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(delta({ content: 'One' })) })
    const llm = (await createExternalModel({ url: () => s.url, stallMs: 150 }).connect())!
    const err = await llm.chat('Write.', () => {}).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).not.toBe('AbortError')
    expect(String(err.message)).toMatch(/went quiet/)
    const quiet = await serve({ '/v1/models': models, '/tokenize': () => {} })
    expect(await (await createExternalModel({ url: () => quiet.url, stallMs: 150 }).connect())!.count(['abcdef'])).toEqual([2])
  })
  it('estimates high for writing that takes more tokens than letters', async () => {
    const s = await serve({ '/v1/models': models })
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect((await llm.count(['会議の議事録を作成してください。']))[0]).toBeGreaterThanOrEqual(16)
  })
  it('works with a server that has no /props or /tokenize: the usual context, counts estimated high', async () => {
    const s = await serve({ '/v1/models': json({ data: [{ id: 'mlx-community/Qwen3.8-27B-4bit' }] }), '/v1/chat/completions': stream(delta({ content: 'ok' })) })
    const llm = (await createExternalModel({ url: () => s.url }).connect())!
    expect(llm).toMatchObject({ name: 'Qwen3.8-27B-4bit', contextSize: 32768 - 4096 })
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

describe('a server Yogurt starts and stops itself', () => {
  /** a server that only answers while it is "running", and the commands that were run */
  const managed = async (o: { starts?: boolean; chat?: Handler } = {}) => {
    let up = false
    const ran: string[] = []
    const s = await serve({
      '/v1/models': (req, res, body) => { if (up) void models(req, res, body); else res.writeHead(503).end('{}') },
      '/v1/chat/completions': o.chat ?? stream(delta({ content: 'ok' })),
    })
    const run = (command: string) => {
      ran.push(command)
      if (command === 'start' && o.starts !== false) up = true
      if (command === 'stop') up = false
      return { done: Promise.resolve(), kill() {} }
    }
    const model = createExternalModel({ url: () => s.url, commands: () => ({ start: 'start', stop: 'stop' }), run, pollMs: 10, idleMs: 60, startWaitMs: 300 })
    return { model, ran, s, up: (v: boolean) => { up = v } }
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('starts it for a summary when it is not running, and stops it once the summaries are done', async () => {
    const m = await managed()
    const llm = (await m.model.connect())!
    expect(m.ran).toEqual(['start'])
    expect(await llm.chat('Write.', () => {})).toBe('ok')
    // the title that follows in time is written by it too, without another start
    expect(await (await m.model.connect())!.chat('Title.', () => {})).toBe('ok')
    expect(m.ran).toEqual(['start'])
    await wait(150)
    expect(m.ran).toEqual(['start', 'stop'])
    // and the next summary starts it again
    expect(await m.model.connect()).toBeDefined()
    expect(m.ran).toEqual(['start', 'stop', 'start'])
  })
  it('leaves a server alone that was running already', async () => {
    const m = await managed()
    m.up(true)
    expect(await (await m.model.connect())!.chat('Write.', () => {})).toBe('ok')
    await wait(150)
    expect(m.ran).toEqual([])
  })
  it('is not stopped while it is still writing', async () => {
    let finish = () => {}
    const m = await managed({ chat: (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(delta({ content: 'ok' })); finish = () => res.end('data: [DONE]\n\n') } })
    const answer = (await m.model.connect())!.chat('Write.', () => {})
    await wait(200)
    expect(m.ran).toEqual(['start'])
    finish()
    expect(await answer).toBe('ok')
    await wait(150)
    expect(m.ran).toEqual(['start', 'stop'])
  })
  it("gives up on one that never answers and stops what it started, so Yogurt's own model writes", async () => {
    const m = await managed({ starts: false })
    expect(await m.model.connect()).toBeUndefined()
    expect(m.ran).toEqual(['start', 'stop'])
  })
  it('never starts it just to say in Settings whether it is there', async () => {
    const m = await managed()
    expect(await m.model.check()).toEqual({ starts: true })
    expect(m.ran).toEqual([])
  })
  it('stops what it started when Yogurt quits', async () => {
    const m = await managed()
    await m.model.connect()
    m.model.shutdown()
    expect(m.ran).toEqual(['start', 'stop'])
    m.model.shutdown()
    expect(m.ran).toEqual(['start', 'stop'])
  })
  it('runs a real command in a shell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-run-'))
    try {
      await runCommand(`echo started > "${join(dir, 'out.txt')}"`).done
      expect(readFileSync(join(dir, 'out.txt'), 'utf8').trim()).toBe('started')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

it('names a model by its folder when the last part only says how it was packed', () => {
  expect(modelLabel('/Users/x/models/qwen3-8-mlx/4-bit')).toBe('qwen3-8-mlx 4-bit')
  expect(modelLabel('mlx-community/Qwen3.8-27B-4bit')).toBe('Qwen3.8-27B-4bit')
  expect(modelLabel('4-bit')).toBe('4-bit')
})
