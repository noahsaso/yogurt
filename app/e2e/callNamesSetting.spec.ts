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
const saved = (userData: string) => { try { return JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).myCallNames } catch { return undefined } }

test('other names in calls are saved when the field is left, shown as kept, there after a relaunch, and cleared when emptied', async () => {
  const a = await launch()
  let { app, page } = a
  try {
    await openFromCorner(page, 'settings-open', 'recording')
    const field = page.getByTestId('settings-call-names')
    await expect(field).toHaveValue('')
    await field.fill(' Sam R. ,sam rivera-lee,, SAM R. ')
    await field.press('Enter')
    await expect(field).toHaveValue('Sam R., sam rivera-lee')
    await expect.poll(() => saved(a.userData)).toEqual(['Sam R.', 'sam rivera-lee'])
    await app.close()
    ;({ app, page } = await launch(a.userData))
    await openFromCorner(page, 'settings-open', 'recording')
    await expect(page.getByTestId('settings-call-names')).toHaveValue('Sam R., sam rivera-lee')
    await page.getByTestId('settings-call-names').fill('')
    await page.getByTestId('settings-call-names').press('Enter')
    await expect.poll(() => saved(a.userData)).toBeUndefined()
  } finally { await app.close() }
})
