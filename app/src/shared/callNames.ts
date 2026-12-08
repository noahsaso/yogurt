/** The names the person goes by in call apps, beside their name in Settings (Settings → Other names in calls). */
export const CALL_NAMES_MAX = 12
const NAME_MAX = 60

/**
 * A typed list (commas or lines apart) or a saved one, as it is kept: each a name of at most 60 characters with a
 * letter in it, none twice whatever the capitals, at most twelve. undefined: neither text nor a list
 */
export function cleanCallNames(v: unknown): string[] | undefined {
  const parts = typeof v === 'string' ? v.split(/[,\n]/) : Array.isArray(v) ? v : undefined
  if (!parts) return undefined
  const out: string[] = []
  for (const part of parts) {
    if (typeof part !== 'string') continue
    const name = part.replace(/\s+/g, ' ').trim()
    if (!name || name.length > NAME_MAX || !/\p{L}/u.test(name)) continue
    if (out.some((n) => n.toLowerCase() === name.toLowerCase())) continue
    out.push(name)
    if (out.length === CALL_NAMES_MAX) break
  }
  return out
}
