import { openFromCorner } from './cornerNavigation'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')

async function launch(userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))) {
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page, userData }
}
const saved = (userData: string) => { try { return JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).summaryInstructions } catch { return undefined } }

test('summary instructions are saved when the field is left, shown as saved, kept after a relaunch, and cleared when emptied', async () => {
  const a = await launch()
  let { app, page } = a
  try {
    await openFromCorner(page, 'settings-open', 'recording')
    const field = page.getByTestId('settings-summary-instructions')
    await expect(field).toHaveValue('')
    await field.fill('  More detail.\nNext steps with context.  ')
    await page.getByTestId('settings-heading').click()
    await expect(field).toHaveValue('More detail.\nNext steps with context.')
    await expect.poll(() => saved(a.userData)).toBe('More detail.\nNext steps with context.')
    await app.close()
    ;({ app, page } = await launch(a.userData))
    await openFromCorner(page, 'settings-open', 'recording')
    await expect(page.getByTestId('settings-summary-instructions')).toHaveValue('More detail.\nNext steps with context.')
    await page.getByTestId('settings-summary-instructions').fill('')
    await page.getByTestId('settings-heading').click()
    await expect.poll(() => saved(a.userData)).toBeUndefined()
  } finally { await app.close() }
})

test('summary instructions typed and never left are still saved: leaving Settings by shortcut, and soon after typing stops', async () => {
  const { app, page, userData } = await launch()
  try {
    await openFromCorner(page, 'settings-open', 'recording')
    const field = page.getByTestId('settings-summary-instructions')
    await field.click()
    await field.pressSequentially('A section for each topic.')
    // the caret is still in the field: the shortcut for home takes Settings off screen
    await page.keyboard.press('ControlOrMeta+1')
    await expect(page.getByTestId('home')).toBeVisible()
    await expect.poll(() => saved(userData)).toBe('A section for each topic.')
    await openFromCorner(page, 'settings-open', 'recording')
    await expect(field).toHaveValue('A section for each topic.')
    await field.click()
    await field.press('End')
    await field.pressSequentially(' Short bullets.')
    // nothing else is done: what was typed is saved by itself (a quit with the caret in the field loses nothing)
    await expect.poll(() => saved(userData), { timeout: 5000 }).toBe('A section for each topic. Short bullets.')
    await expect(field).toHaveValue('A section for each topic. Short bullets.')
  } finally { await app.close() }
})
