/** A model server on this computer that writes summaries when it is running (Settings → Summary; main/notes/external.ts). */

/** only this computer: meeting text never goes anywhere else */
const HOSTS = ['127.0.0.1', 'localhost', '[::1]']

/**
 * The address as it is saved: "http://127.0.0.1:8082", whatever path or slash was typed after it.
 * undefined: not text. null: text that is not an address on this computer with a port. '': none.
 */
/** a command of the person's that starts or stops their model server: one line, at most this long */
export const SUMMARY_COMMAND_MAX = 500
/** undefined: not text */
export const cleanSummaryCommand = (v: unknown): string | undefined =>
  typeof v === 'string' ? v.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, SUMMARY_COMMAND_MAX).trim() : undefined

export function cleanSummaryServer(v: unknown): string | null | undefined {
  if (typeof v !== 'string') return undefined
  const typed = v.trim()
  if (!typed) return ''
  let url: URL
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`) } catch { return null }
  if (url.protocol !== 'http:' || !HOSTS.includes(url.hostname) || !url.port || url.username || url.password) return null
  return `http://${url.hostname}:${url.port}`
}
