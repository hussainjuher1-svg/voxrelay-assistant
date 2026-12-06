/**
 * Token estimation (ASSUMPTION): ~4 characters per token, a common
 * heuristic that works acceptably for EN/BN/AR mixed text. Chunk sizing
 * and evidence budgets use this; the real provider reports actual usage
 * for billing/latency numbers.
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
