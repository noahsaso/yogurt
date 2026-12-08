import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))
import { hookPreferences } from '../src/main/preferences'
import { loadSettings, summaryServerSetting, updateSettings } from '../src/main/settings'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear() })

it('saves only an address on this computer, says which model answers there, and resets without changing other preferences', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-summary-server-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  let model: string | undefined = 'Inkling-2-Mini-IQ4_NL'
  const checked: string[] = []
  hookPreferences({ setShowNextMeeting: vi.fn(), file, permissions: {} as Parameters<typeof hookPreferences>[0]['permissions'], ask: false, setLogin() {}, loginOn: () => false, macName: () => '', relaunch: () => false, setTrayVisible() {}, setDockVisible() {},
    // asked after the address is saved: it reads the saved one
    checkSummaryServer: async () => { checked.push(summaryServerSetting(loadSettings(file))); return model ? { model } : {} } })
  const get = () => handlers.get('settings:get')!()
  const set = (value: unknown) => handlers.get('settings:summary-server')!(null, value)
  expect(get().summaryServer).toBe('')
  updateSettings(file, { language: 'ja', theme: 'dark' })
  expect(await set(' localhost:8082/v1/ ')).toEqual({ url: 'http://localhost:8082', model: 'Inkling-2-Mini-IQ4_NL' })
  expect(get().summaryServer).toBe('http://localhost:8082')
  expect(checked).toEqual(['http://localhost:8082'])
  for (const bad of [null, 42, {}, 'https://127.0.0.1:8082', 'http://192.168.1.5:8082', 'http://example.com:80', 'http://127.0.0.1']) expect(await set(bad), String(bad)).toBeUndefined()
  expect(get().summaryServer).toBe('http://localhost:8082')
  expect(checked).toHaveLength(1)
  model = undefined
  expect(await set('http://127.0.0.1:9')).toEqual({ url: 'http://127.0.0.1:9' })
  expect(await handlers.get('settings:summary-server-check')!()).toEqual({})
  expect(await set('')).toEqual({ url: '' })
  expect(checked).toHaveLength(3)
  expect(loadSettings(file)).toEqual({ language: 'ja', theme: 'dark' })
  updateSettings(file, { summaryServer: 'http://example.com:80' })
  expect(get().summaryServer).toBe('')
  expect(summaryServerSetting(loadSettings(file))).toBe('')
})
