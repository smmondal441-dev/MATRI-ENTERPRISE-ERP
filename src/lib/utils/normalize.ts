// ============================================================================
// normalize.ts — Shared normalization helpers for duplicate detection
// ----------------------------------------------------------------------------
// Used by PurchaseService / SaleService duplicate guards, the GST & Tax
// Reports (unique-bill counting), and mirrored (byte-for-byte logic) in
// scripts/lib/normalize.mjs for the standalone node dedupe script.
//
// NOTE: scripts/lib/normalize.mjs MUST stay in sync with this file —
// scripts/test-normalize.ts cross-checks both implementations on the same
// test vectors and fails the build check if they drift.
// ============================================================================

/**
 * Normalize a bill / invoice number for duplicate comparison.
 * Uppercase, then strip every non-alphanumeric character (spaces, slashes,
 * hyphens, dots, specials).
 *
 *   'SD2026-2027/01'  → 'SD2026202701'
 *   'SD/2026-2027/01' → 'SD2026202701'   (equal — formatting variant caught)
 *   'sd20262027/01'   → 'SD2026202701'
 *
 * Pure string transform — no DB access, no locale dependence.
 */
export function normalizeBillNo(raw: string | null | undefined): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

/**
 * Normalize a party (supplier / customer) name for duplicate comparison.
 * Lowercase, then strip every non-alphanumeric character — this collapses
 * both spacing and punctuation variants:
 *
 *   'S D Enterprise'  → 'sdenterprise'
 *   'S DEnterprise'   → 'sdenterprise'   (equal — spacing variant caught)
 *   'S D Enterprice'  → 'sdenterprice'   (1 edit away — caught by fuzzy tier)
 */
export function normalizePartyName(raw: string | null | undefined): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

/**
 * Minimum normalized length before fuzzy matching is applied. Short names
 * ('Duke' = 4 chars) have too little signal — a single-character difference
 * is a genuinely different party, so fuzzy checks are skipped entirely.
 */
const FUZZY_MIN_NORMALIZED_LENGTH = 5

/** Similarity threshold for the fuzzy tier (0..1). */
const FUZZY_SIMILARITY_THRESHOLD = 0.85

/**
 * Levenshtein edit distance between two strings (classic DP, O(len·len) —
 * fine for party names).
 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = new Array(b.length + 1)
  let curr = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(
        prev[j] + 1,        // deletion
        curr[j - 1] + 1,   // insertion
        prev[j - 1] + cost // substitution
      )
    }
    const swap = prev
    prev = curr
    curr = swap
  }
  return prev[b.length]
}

/**
 * Fuzzy party-name similarity. Returns true when both normalized names are
 * at least FUZZY_MIN_NORMALIZED_LENGTH chars AND their edit-distance ratio
 * is >= 0.85 — so 'sdenterprice' vs 'sdenterprise' (ratio 0.9) matches
 * while 'duke' vs 'dukes' (length 4 — guard skips fuzzy) does NOT.
 *
 * Exact normalized equality should be checked separately (tier 1) before
 * calling this (tier 2).
 */
export function similarPartyName(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const na = normalizePartyName(a)
  const nb = normalizePartyName(b)
  if (na === nb) return true
  // Short-name guard — fuzzy matching only for names with enough signal.
  if (na.length < FUZZY_MIN_NORMALIZED_LENGTH || nb.length < FUZZY_MIN_NORMALIZED_LENGTH) {
    return false
  }
  const dist = levenshtein(na, nb)
  const ratio = 1 - dist / Math.max(na.length, nb.length)
  return ratio >= FUZZY_SIMILARITY_THRESHOLD
}
