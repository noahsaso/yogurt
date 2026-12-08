/** The person's standing instructions for how summaries are written (Settings → Summary). */
export const SUMMARY_INSTRUCTIONS_MAX = 2000

/** What is saved and sent to the model: plain line breaks, no blank edges, at most the limit. undefined: not text */
export function cleanSummaryInstructions(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  // a character in two halves (an emoji) on the limit is left out whole
  return v.replace(/\r\n?/g, '\n').trim().slice(0, SUMMARY_INSTRUCTIONS_MAX).replace(/[\uD800-\uDBFF]$/, '').trim()
}
