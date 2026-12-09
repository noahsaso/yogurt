import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))
import { hookPreferences } from '../src/main/preferences'
import { loadSettings, summaryInstructionsSetting, updateSettings } from '../src/main/settings'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear() })

it('is empty by default, saves cleaned text within the limit, ignores what is not text and resets without changing other preferences', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-summary-instructions-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  hookPreferences({ setShowNextMeeting: vi.fn(), file, permissions: {} as Parameters<typeof hookPreferences>[0]['permissions'], ask: false, setLogin() {}, loginOn: () => false, macName: () => '', relaunch: () => false, setTrayVisible() {}, setDockVisible() {} })
  const get = () => handlers.get('settings:get')!()
  const set = (value: unknown) => handlers.get('settings:summary-instructions')!(null, value)
  expect(get().summaryInstructions).toBe('')
  updateSettings(file, { language: 'ja', spoken: 'multi', theme: 'dark' })
  expect(set('  More detail.\r\nShort bullets.  ')).toBe('More detail.\nShort bullets.')
  expect(get().summaryInstructions).toBe('More detail.\nShort bullets.')
  expect(summaryInstructionsSetting(loadSettings(file))).toBe('More detail.\nShort bullets.')
  for (const value of [null, undefined, true, 42, {}, []]) expect(set(value)).toBeUndefined()
  expect(get().summaryInstructions).toBe('More detail.\nShort bullets.')
  expect(set('x'.repeat(6000))).toHaveLength(5000)
  expect(loadSettings(file).summaryInstructions).toHaveLength(5000)
  expect(set('   ')).toBe('')
  expect(loadSettings(file)).toEqual({ language: 'ja', spoken: 'multi', theme: 'dark' })
  updateSettings(file, { summaryInstructions: 7 as unknown as string })
  expect(get().summaryInstructions).toBe('')
})
