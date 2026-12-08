/** The person's standing instructions for how summaries are written (Settings → Summary). */
export const SUMMARY_INSTRUCTIONS_MAX = 2000

/** What is saved and sent to the model: plain line breaks, no blank edges, at most the limit. undefined: not text */
export function cleanSummaryInstructions(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  return v.replace(/\r\n?/g, '\n').trim().slice(0, SUMMARY_INSTRUCTIONS_MAX).trim()
}
