import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))
import { hookPreferences } from '../src/main/preferences'
import { callNamesSetting, learnCallName, loadSettings, updateSettings } from '../src/main/settings'
import { cleanCallNames } from '../src/shared/callNames'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear() })
const settingsFile = () => { const dir = mkdtempSync(join(tmpdir(), 'yogurt-call-names-')); dirs.push(dir); return join(dir, 'settings.json') }

it('cleans a typed list of names: commas or lines apart, no doubles, nothing that is not a name', () => {
  expect(cleanCallNames(7)).toBeUndefined()
  expect(cleanCallNames('')).toEqual([])
  expect(cleanCallNames(' Alex Morgan ,alex m.\n ALEX MORGAN, , 123, Lex ')).toEqual(['Alex Morgan', 'alex m.', 'Lex'])
  expect(cleanCallNames(['Alex  Morgan', 4, 'x'.repeat(61)])).toEqual(['Alex Morgan'])
  expect(cleanCallNames(Array.from({ length: 30 }, (_, i) => `Name ${String.fromCharCode(65 + i)}`))).toHaveLength(12)
})

it('saves the names the person goes by in calls without changing other preferences', () => {
  const file = settingsFile()
  hookPreferences({ setShowNextMeeting: vi.fn(), file, permissions: {}, ask: false, setLogin() {}, loginOn: () => false, macName: () => '', relaunch: () => false } as unknown as Parameters<typeof hookPreferences>[0])
  const get = () => handlers.get('settings:get')!()
  const set = (value: unknown) => handlers.get('settings:call-names')!(null, value)
  expect(get().callNames).toEqual([])
  updateSettings(file, { theme: 'dark' })
  expect(set('Alex Morgan, Lex M.')).toEqual(['Alex Morgan', 'Lex M.'])
  expect(get().callNames).toEqual(['Alex Morgan', 'Lex M.'])
  expect(set(42)).toBeUndefined()
  expect(callNamesSetting(loadSettings(file))).toEqual(['Alex Morgan', 'Lex M.'])
  expect(set('')).toEqual([])
  expect(loadSettings(file)).toEqual({ theme: 'dark' })
})

it('keeps a name learned from a call next to the typed ones, once', () => {
  const file = settingsFile()
  updateSettings(file, { myCallNames: ['Alex Morgan'] })
  learnCallName(file, 'Lex M.')
  learnCallName(file, 'lex m.')
  learnCallName(file, '   ')
  expect(callNamesSetting(loadSettings(file))).toEqual(['Alex Morgan', 'Lex M.'])
  // a full list drops its oldest for the newest
  for (let i = 0; i < 14; i++) learnCallName(file, `Name ${String.fromCharCode(65 + i)}`)
  const kept = callNamesSetting(loadSettings(file))
  expect(kept).toHaveLength(12)
  expect(kept.at(-1)).toBe('Name N')
  expect(kept).not.toContain('Alex Morgan')
})
