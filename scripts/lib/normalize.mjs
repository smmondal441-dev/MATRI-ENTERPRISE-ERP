// ============================================================================
// scripts/lib/normalize.mjs — Node-side mirror of src/lib/utils/normalize.ts
// ----------------------------------------------------------------------------
// MUST stay byte-for-byte in LOGIC with src/lib/utils/normalize.ts.
// scripts/test-normalize.ts cross-checks both implementations on the same
// test vectors and fails if they drift. This file exists because the
// standalone node scripts (dedupe-purchases.mjs) cannot import TypeScript.
// ============================================================================

export function normalizeBillNo(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

export function normalizePartyName(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

const FUZZY_MIN_NORMALIZED_LENGTH = 5
const FUZZY_SIMILARITY_THRESHOLD = 0.85

function levenshtein(a, b) {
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

export function similarPartyName(a, b) {
  const na = normalizePartyName(a)
  const nb = normalizePartyName(b)
  if (na === nb) return true
  if (na.length < FUZZY_MIN_NORMALIZED_LENGTH || nb.length < FUZZY_MIN_NORMALIZED_LENGTH) {
    return false
  }
  const dist = levenshtein(na, nb)
  const ratio = 1 - dist / Math.max(na.length, nb.length)
  return ratio >= FUZZY_SIMILARITY_THRESHOLD
}

/** Integer cents — float-safe monetary comparison key. */
export function cents(x) {
  return Math.round((Number(x) || 0) * 100)
}
