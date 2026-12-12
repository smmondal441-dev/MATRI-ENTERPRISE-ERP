// ============================================================================
// Number to Words (Indian system) — for invoice "Words in Rupees"
// ============================================================================

const ones = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
]

const tens = [
  '', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety',
]

function twoDigits(n: number): string {
  if (n < 20) return ones[n]
  return tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : '')
}

function threeDigits(n: number): string {
  const hundred = Math.floor(n / 100)
  const rest = n % 100
  let out = ''
  if (hundred) out += ones[hundred] + ' Hundred'
  if (rest) out += (hundred ? ' ' : '') + twoDigits(rest)
  return out
}

export function amountToWords(amount: number): string {
  if (amount === 0) return 'Zero Rupees Only'
  const negative = amount < 0
  amount = Math.abs(amount)
  const rupees = Math.floor(amount)
  const paise = Math.round((amount - rupees) * 100)

  let result = ''
  let n = rupees

  const crore = Math.floor(n / 10000000)
  n %= 10000000
  const lakh = Math.floor(n / 100000)
  n %= 100000
  const thousand = Math.floor(n / 1000)
  n %= 1000
  const hundred = n

  if (crore) result += twoDigits(crore) + ' Crore '
  if (lakh) result += twoDigits(lakh) + ' Lakh '
  if (thousand) result += twoDigits(thousand) + ' Thousand '
  if (hundred) result += threeDigits(hundred)

  result = result.trim() || 'Zero'
  let out = (negative ? 'Minus ' : '') + result + ' Rupees'
  if (paise > 0) out += ' and ' + twoDigits(paise) + ' Paise'
  out += ' Only'
  return out
}

// ----------------------------------------------------------------------------
// Format currency / numbers
// ----------------------------------------------------------------------------

export function formatINR(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(amount || 0)
}

export function formatNumber(amount: number, decimals = 2): string {
  return new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: decimals,
    minimumFractionDigits: decimals,
  }).format(amount || 0)
}

export function formatDate(iso: string): string {
  if (!iso) return ''
  // Parse YYYY-MM-DD as a local date to avoid UTC timezone drift.
  // `new Date('2026-12-01')` in V8 treats it as UTC midnight, which shifts
  // to 30-Nov in IST (UTC+5:30). We explicitly build a local-midnight Date.
  const s = String(iso).slice(0, 10)
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  let d: Date
  if (m) {
    d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  } else {
    d = new Date(iso)
  }
  if (isNaN(d.getTime())) return iso
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

// ----------------------------------------------------------------------------
// Strict date-wise sorting (global — all transaction modules)
// ----------------------------------------------------------------------------

/**
 * Normalize a business date string to a zero-padded `YYYY-MM-DD` key so that
 * plain lexicographic string comparison always matches chronological order.
 */
export function normalizeDateKey(d: string | undefined | null): string {
  if (!d) return ''
  const s = String(d).slice(0, 10)
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return s
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

/**
 * Sort transaction rows STRICTLY by their business `date` field, descending.
 */
export function sortByDateDesc<
  T extends { date?: string; id?: number; created_at?: string },
>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const da = normalizeDateKey(a.date)
    const db = normalizeDateKey(b.date)
    if (da !== db) return db.localeCompare(da)
    const idDiff = (b.id ?? 0) - (a.id ?? 0)
    if (idDiff !== 0) return idDiff
    return String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
  })
}

// ----------------------------------------------------------------------------
// CSV / Excel export utilities
// ----------------------------------------------------------------------------

export function downloadCSV(filename: string, rows: (string | number)[][]) {
  const csv = rows
    .map((r) =>
      r
        .map((cell) => {
          const s = String(cell ?? '')
          if (s.includes(',') || s.includes('"') || s.includes('\n')) {
            return '"' + s.replace(/"/g, '""') + '"'
          }
          return s
        })
        .join(',')
    )
    .join('\n')

  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export function downloadJSON(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: 'application/json',
  })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// ----------------------------------------------------------------------------
// Misc helpers
// ----------------------------------------------------------------------------

/**
 * Today's date as a local calendar `YYYY-MM-DD` string.
 *
 * FIX: The previous implementation used `new Date().toISOString().slice(0, 10)`
 * which returns UTC date. Between 00:00 and 05:29 IST, `toISOString()` still
 * reports the previous day's date (because IST = UTC+5:30), causing the app
 * to think "today" is yesterday. This version builds the string from local
 * calendar components so it always matches the user's wall clock.
 */
export function todayISO(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

// ============================================================================
// decimal.js — exact currency / weight math helpers
// ----------------------------------------------------------------------------
// Indian FMCG distribution involves per-piece rates that don't divide cleanly
// (e.g. ₹600 per Bag of 200 Pcs = ₹3.00/Pcs; ₹700 per Bag of 240 Pcs =
// ₹2.9166…/Pcs). Native JS float math produces ₹2.9166666666666665 which
// cascades into rounding drift across GST, totals, and profit. Using
// `Decimal` with `ROUND_HALF_UP` and 2-dp rounding at each step keeps the
// ledger mathematically exact and auditor-clean.
// ============================================================================

import Decimal from 'decimal.js'

// Configure decimal.js for currency-grade precision.
// ROUND_HALF_UP is the standard rounding mode for Indian accounting (matches
// Tally / SAP behavior). 20 internal digits is more than enough for currency
// while preventing float-precision bleed.
Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP })

/**
 * Round a number to 2 decimal places using Decimal + ROUND_HALF_UP.
 * Returns a plain JS number for easy use in existing code.
 */
export function round2(val: number | Decimal): number {
  return new Decimal(val || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

// ----------------------------------------------------------------------------
// Weight (Gram / Kg) helpers — integer Grams as the base unit
// ----------------------------------------------------------------------------
// The dynamic product unit conversion system uses `conversion_factor`
// configured per product (e.g. 1 Bag = 30 Pcs, 1 Peti = X Pcs). For LOOSE
// products sold by weight, we treat integer **Grams** as the base unit so
// that selecting "Gram" never divides into fractional Kg floats.
//
//   1 Kg = 1000 Gm  (always integer — no float drift)
//
// The POS cart math converts any Kg input to Grams first, does all math in
// integer Grams, then formats back to Kg+Gm for display.
// ----------------------------------------------------------------------------

/**
 * Convert a qty entered in `unit` ('Kg' or 'Gm') to integer Grams.
 *
 *   toBaseGrams(2, 'Kg') → 2000
 *   toBaseGrams(500, 'Gm') → 500
 *   toBaseGrams(0.25, 'Kg') → 250
 *
 * Uses Decimal for the Kg→Gm multiply so 0.25 × 1000 = 250 exactly (not
 * 250.00000000000003).
 */
export function toBaseGrams(qty: number, unit: string): number {
  const q = new Decimal(qty || 0)
  if (unit === 'Kg') {
    return q.times(1000).toNumber()
  }
  // 'Gm' or any other unit — treat as Grams directly
  return q.toNumber()
}

/**
 * Format a total-Grams value into a human-readable "X Kg Y Gm" string.
 *
 *   formatGramsToKgGm(2000) → "2 Kg"
 *   formatGramsToKgGm(2500) → "2 Kg 500 Gm"
 *   formatGramsToKgGm(500)  → "500 Gm"
 *   formatGramsToKgGm(0)    → "0 Gm"
 */
export function formatGramsToKgGm(totalGrams: number): string {
  const g = Math.round(totalGrams || 0)
  const kg = Math.floor(g / 1000)
  const rem = g % 1000
  if (kg > 0 && rem > 0) return `${kg} Kg ${rem} Gm`
  if (kg > 0) return `${kg} Kg`
  return `${rem} Gm`
}

/**
 * Calculate the line amount for a weight-based sale where the rate is given
 * per Kg and the quantity is in Grams.
 *
 *   calcGramAmount(200, 500) → 100  (₹200/Kg × 0.5 Kg = ₹100)
 *
 * Uses Decimal so 200 × (500/1000) = 100 exactly, rounded to 2dp.
 */
export function calcGramAmount(kgRate: number, grams: number): number {
  const rate = new Decimal(kgRate || 0)
  const g = new Decimal(grams || 0)
  // amount = kgRate × (grams / 1000)
  const amount = rate.times(g.div(1000))
  return amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

// ----------------------------------------------------------------------------
// calcDecimalLine — exact line-item math for POS / invoice computation
// ----------------------------------------------------------------------------
// Centralizes the per-line taxable → CGST → SGST → total → profit chain in a
// single Decimal-based helper so every module (SalesBill, SaleEditDialog,
// GodownPickList) produces identical numbers for the same inputs.
//
// All outputs are rounded to 2 decimal places using ROUND_HALF_UP at each
// step (not just at the end) so intermediate values stay auditor-clean.
// ----------------------------------------------------------------------------

export interface DecimalLineInput {
  /** Selling rate per base unit (Pcs or Kg). */
  rate: number
  /** Quantity in the base unit (Pcs for packaged, Grams for loose weight items). */
  qty: number
  /**
   * Product conversion factor (e.g. 30 for "1 Bag = 30 Pcs"). Used to
   * compute the per-outer (per Bag/Peti) rate when needed. Pass 1 for
   * loose products or custom items.
   */
  conversionFactor?: number
  /**
   * When true, `qty` is treated as Grams and `rate` as per-Kg. The helper
   * converts Grams → Kg via Decimal division before computing the taxable
   * amount so no fractional-Kg float drift occurs.
   */
  isGramUnit?: boolean
  /** GST % for this line (0, 5, 12, 18). CGST = SGST = gstPercent / 2. */
  gstPercent?: number
  /** Optional flat discount amount applied after GST (subtracted from total). */
  discountAmount?: number
}

export interface DecimalLineResult {
  /** Effective quantity in the base unit (Pcs, or Kg for gram-unit lines). */
  effectiveQty: number
  /** Taxable amount = rate × effectiveQty (2dp). */
  taxableAmount: number
  /** CGST = taxable × (gstPercent / 2) / 100 (2dp). */
  cgst: number
  /** SGST = taxable × (gstPercent / 2) / 100 (2dp). */
  sgst: number
  /** Pre-discount total = taxable + cgst + sgst (2dp). */
  preDiscountTotal: number
  /** Flat discount amount applied (2dp, passed through). */
  discountAmount: number
  /** Grand total = preDiscountTotal − discountAmount (2dp, min 0). */
  total: number
  /** Per-outer (per Bag/Peti) rate = rate × conversionFactor (2dp). */
  ratePerOuter: number
}

/**
 * Compute a complete line-item result using Decimal arithmetic with
 * ROUND_HALF_UP at each step. See `DecimalLineInput` for parameter docs.
 */
export function calcDecimalLine(input: DecimalLineInput): DecimalLineResult {
  const rate = new Decimal(input.rate || 0)
  const cf = new Decimal(input.conversionFactor || 1)
  const gstPct = new Decimal(input.gstPercent || 0)
  const discount = new Decimal(input.discountAmount || 0)

  // ---- Effective quantity ----
  // For gram-unit lines, qty is in Grams; convert to Kg via Decimal division
  // so 500g → 0.5 Kg exactly (not 0.5000000000000001).
  let effectiveQty: Decimal
  if (input.isGramUnit) {
    effectiveQty = new Decimal(input.qty || 0).div(1000)
  } else {
    effectiveQty = new Decimal(input.qty || 0)
  }

  // ---- Taxable = rate × effectiveQty ----
  const taxable = rate.times(effectiveQty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)

  // ---- CGST / SGST ----
  const halfGst = gstPct.div(2)
  const cgst = taxable.times(halfGst).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  const sgst = taxable.times(halfGst).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)

  // ---- Pre-discount total ----
  const preDiscountTotal = taxable.plus(cgst).plus(sgst).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)

  // ---- Grand total (discount applied, floored at 0) ----
  let total = preDiscountTotal.minus(discount)
  if (total.isNegative()) total = new Decimal(0)
  total = total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)

  // ---- Per-outer rate ----
  const ratePerOuter = rate.times(cf).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)

  return {
    effectiveQty: effectiveQty.toNumber(),
    taxableAmount: taxable.toNumber(),
    cgst: cgst.toNumber(),
    sgst: sgst.toNumber(),
    preDiscountTotal: preDiscountTotal.toNumber(),
    discountAmount: discount.toNumber(),
    total: total.toNumber(),
    ratePerOuter: ratePerOuter.toNumber(),
  }
}
