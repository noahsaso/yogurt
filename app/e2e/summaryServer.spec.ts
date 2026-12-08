import { openFromCorner } from './cornerNavigation'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')

async function launch() {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page, userData }
}
const saved = (userData: string) => { try { return JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).summaryServer } catch { return undefined } }

/** a stand-in model server on this computer: says which model it has and writes one fixed summary */
async function standIn(): Promise<{ url: string; server: Server; chats: () => number }> {
  let chats = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: '/models/Stand-In-Model.gguf' }] })); return }
      if (req.url === '/v1/chat/completions') {
        chats++
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const content of ['## From the model server\n', '- Written elsewhere.\n', '## Next steps\n', '- **Ann:** Send it.']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(404).end('{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, chats: () => chats }
}
const close = (server: Server) => new Promise((r) => { server.closeAllConnections(); server.close(r) })

test('the summary model server setting says what answers there, and refuses an address that is not this computer', async () => {
  const { app, page, userData } = await launch()
  const s = await standIn()
  try {
    await openFromCorner(page, 'settings-open', 'recording')
    const field = page.getByTestId('settings-summary-server'), status = page.getByTestId('settings-summary-server-status')
    await expect(field).toHaveValue('')
    await expect(status).toBeHidden()
    await field.fill(`${s.url.replace('http://', '')}/v1/`)
    await field.press('Enter')
    await expect(status).toHaveText('Connected to Stand-In-Model')
    await expect(field).toHaveValue(s.url)
    expect(saved(userData)).toBe(s.url)

    await field.fill('http://example.com:80')
    await field.press('Enter')
    await expect(status).toHaveText('Use an address on this computer, like http://127.0.0.1:8082.')
    expect(saved(userData)).toBe(s.url)

    await close(s.server)
    await field.fill(s.url.replace('127.0.0.1', 'localhost'))
    await field.press('Enter')
    await expect(status).toHaveText("Not reachable. Yogurt's own model writes summaries until it is.")

    await field.fill('')
    await field.press('Enter')
    await expect(status).toBeHidden()
    await expect.poll(() => saved(userData)).toBeUndefined()
  } finally { await app.close(); await close(s.server).catch(() => {}) }
})

test("a summary is written by the model server and says so; with the server gone, Yogurt's own model writes it", async () => {
  const { app, page } = await launch()
  const s = await standIn()
  try {
    const id = await app.evaluate(async () => (await (globalThis as unknown as { __fake__: { chatMeetings(): Promise<string[]> } }).__fake__.chatMeetings())[0])
    expect(await page.evaluate((url) => window.yogurt.settings.setSummaryServer(url), s.url)).toEqual({ url: s.url, model: 'Stand-In-Model' })
    await page.evaluate(id => window.yogurt.nav.go(`/note/${id}`), id)
    await page.getByTestId('note-summary-tab').click()
    await page.evaluate(id => window.yogurt.notes.writeAgain(id, ''), id)
    const summary = page.getByTestId('note-enhanced-editor')
    await expect(summary).toContainText('Written elsewhere.')
    await expect(page.getByTestId('note-written-by')).toHaveText('Written by Stand-In-Model')
    expect(s.chats()).toBeGreaterThan(0)

    await close(s.server)
    await page.evaluate(id => window.yogurt.notes.writeAgain(id, ''), id)
    await expect(summary).not.toContainText('Written elsewhere.')
    await expect(page.getByTestId('note-written-by')).not.toHaveText('Written by Stand-In-Model')
  } finally { await app.close(); await close(s.server).catch(() => {}) }
})
