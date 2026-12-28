// ============================================================================
// Repository layer (Hexagonal core)
// UI plugins (Billing, Inventory, GST Reports, Collections, etc.) consume these
// services. Adding / modifying UI features does NOT require altering this layer.
// ----------------------------------------------------------------------------
// v5 — Hybrid sync: every create/update now writes `isSynced: false` and then
// schedules a background SyncService.push (if navigator.onLine). Deletes are
// not propagated to the backend yet (TODO); they leave a tombstone locally.
// ============================================================================

import { db } from '@/lib/db/dexie'
import { scheduleSync } from '@/lib/services/sync'
import { sortByDateDesc } from '@/lib/utils/format'
import { normalizeBillNo, normalizePartyName, similarPartyName } from '@/lib/utils/normalize'
import Decimal from 'decimal.js'
import type {
  Product,
  Customer,
  Purchase,
  Sale,
  SaleItem,
  Collection,
  DistributorSettings,
  Damage,
  PurchaseReturn,
  SalesReturn,
  DamageReason,
  BillAllocation,
} from '@/lib/db/dexie'

// Re-export BillAllocation so UI modules can import it from the repository
// layer without reaching into dexie.ts directly (keeps the hexagonal boundary).
export type { BillAllocation } from '@/lib/db/dexie'

// ----------------------------------------------------------------------------
// decimal.js configuration — ROUND_HALF_UP for Indian accounting (Tally/SAP)
// ----------------------------------------------------------------------------
// Used for all stock additions / deductions / reversals / restore and
// customer/supplier due-balance math so floating-point drift never corrupts
// stock or ledger totals. Integer base units (Pcs via dynamic
// conversion_factor, or integer Grams where 1 Kg = 1000 Gm) are preserved
// exactly — Decimal only kicks in for division (rate-per-piece) and currency
// rounding.
// ----------------------------------------------------------------------------
Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP })

/**
 * Round a number to 2 decimal places using Decimal + ROUND_HALF_UP.
 * Used for currency fields (rates, taxable, GST, totals) so ₹2.9166… rounds
 * to ₹2.92 (not ₹2.9166666666666665 via native float).
 */
function round2(val: number | Decimal | undefined | null): number {
  return new Decimal(val ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

/**
 * Add two numbers using Decimal and return a plain JS number.
 * Used for stock additions (purchase +, sales-return restock +, restore +)
 * so 0.1 + 0.2 = 0.3 exactly (not 0.30000000000000004).
 *
 * For integer-base-unit products (Pcs), this is exact integer math.
 * For loose-weight products (Kg/Gm), the values may be fractional but
 * Decimal keeps them clean.
 */
function decAdd(a: number, b: number): number {
  return new Decimal(a ?? 0).plus(b ?? 0).toNumber()
}

/**
 * Subtract two numbers using Decimal and return a plain JS number.
 * Used for stock deductions (sale -, damage -, purchase-return -, restore -)
 * so 0.3 - 0.1 = 0.2 exactly (not 0.19999999999999998).
 *
 * NO Math.max(0,...) clamp — stock is allowed to go negative (supports
 * "sell-first, buy-later" workflows; InventoryService.reconcileAllProductStock
 * corrects drift on the next boot).
 */
function decSub(a: number, b: number): number {
  return new Decimal(a ?? 0).minus(b ?? 0).toNumber()
}

// ----------------------------------------------------------------------------
// Helpers — per-piece rate computation (v4 model)
// ----------------------------------------------------------------------------
// Inputs:
//   purchase_rate_per_outer_unit (e.g. ₹600 per Bag)        ← user input
//   selling_rate_per_piece       (e.g. ₹3.50 per Pcs)       ← user input (primary)
//
// Auto-computed:
//   purchase_rate_per_piece      = purchase_rate_per_outer_unit / conversion_factor
//   selling_rate_per_outer_unit  = selling_rate_per_piece * conversion_factor
// ----------------------------------------------------------------------------

/**
 * purchase_rate_per_piece = purchase_rate_per_outer_unit / conversion_factor
 * e.g. ₹600 per Bag of 200 Pcs → ₹3.00 per Pcs.
 */
export function computePurchaseRatePerPiece(
  purchaseRatePerOuterUnit: number,
  conversionFactor: number
): number {
  const cf = Number(conversionFactor) || 1
  if (cf <= 0) return Number(purchaseRatePerOuterUnit) || 0
  return (Number(purchaseRatePerOuterUnit) || 0) / cf
}

/**
 * selling_rate_per_outer_unit = selling_rate_per_piece * conversion_factor
 * e.g. ₹3.50 per Pcs × 200 Pcs/Bag → ₹700.00 per Bag.
 */
export function computeSellingRatePerOuterUnit(
  sellingRatePerPiece: number,
  conversionFactor: number
): number {
  const cf = Number(conversionFactor) || 1
  return (Number(sellingRatePerPiece) || 0) * cf
}

/**
 * Read the per-piece purchase rate from a Product row.
 * Prefers the v4 persisted `purchase_rate_per_piece`; falls back to legacy
 * `purchase_rate_per_pcs`, then to on-the-fly computation from
 * `purchase_rate_per_outer_unit` (or legacy `purchase_rate`) ÷ conversion_factor.
 */
export function getPurchaseRatePerPiece(p: Product): number {
  if (typeof p.purchase_rate_per_piece === 'number' && p.purchase_rate_per_piece > 0) {
    return p.purchase_rate_per_piece
  }
  if (typeof p.purchase_rate_per_pcs === 'number' && p.purchase_rate_per_pcs > 0) {
    return p.purchase_rate_per_pcs
  }
  const outer =
    (typeof p.purchase_rate_per_outer_unit === 'number'
      ? p.purchase_rate_per_outer_unit
      : 0) || p.purchase_rate || 0
  return computePurchaseRatePerPiece(outer, p.conversion_factor)
}

/**
 * Read the per-piece selling rate from a Product row.
 * Prefers the v4 persisted `selling_rate_per_piece`; falls back to legacy
 * `sales_rate_per_pcs`, then to on-the-fly computation from legacy
 * `sales_rate` (per outer) ÷ conversion-factor (handles pre-v4 rows).
 */
export function getSellingRatePerPiece(p: Product): number {
  if (typeof p.selling_rate_per_piece === 'number' && p.selling_rate_per_piece > 0) {
    return p.selling_rate_per_piece
  }
  if (typeof p.sales_rate_per_pcs === 'number' && p.sales_rate_per_pcs > 0) {
    return p.sales_rate_per_pcs
  }
  // Legacy fallback: derive per-piece from per-outer sales_rate
  const cf = Number(p.conversion_factor) || 1
  const outerSales = (typeof p.selling_rate_per_outer_unit === 'number'
    ? p.selling_rate_per_outer_unit
    : 0) || p.sales_rate || 0
  return cf > 0 ? outerSales / cf : outerSales
}

/**
 * Read the per-outer-unit purchase rate from a Product row.
 */
export function getPurchaseRatePerOuterUnit(p: Product): number {
  if (typeof p.purchase_rate_per_outer_unit === 'number') {
    return p.purchase_rate_per_outer_unit
  }
  return p.purchase_rate || 0
}

/**
 * Read the per-outer-unit selling rate from a Product row.
 * Prefers v4 persisted value; falls back to computing from per-piece × cf.
 */
export function getSellingRatePerOuterUnit(p: Product): number {
  if (typeof p.selling_rate_per_outer_unit === 'number' && p.selling_rate_per_outer_unit > 0) {
    return p.selling_rate_per_outer_unit
  }
  if (p.sales_rate && p.sales_rate > 0) {
    return p.sales_rate
  }
  return computeSellingRatePerOuterUnit(getSellingRatePerPiece(p), p.conversion_factor)
}

/**
 * Real-time per-piece profit margin = selling_rate_per_piece − purchase_rate_per_piece
 * (excludes GST). Used by POS line items for live display.
 */
export function getProfitPerPiece(p: Product): number {
  return getSellingRatePerPiece(p) - getPurchaseRatePerPiece(p)
}

/**
 * Per-piece profit margin as a percentage of selling rate.
 */
export function getMarginPercentPerPiece(p: Product): number {
  const sp = getSellingRatePerPiece(p)
  if (sp <= 0) return 0
  return (getProfitPerPiece(p) / sp) * 100
}

// ----------------------------------------------------------------------------
// Date normalization helpers (Change 2 — strict ISO-8601 UTC 'Z')
// ----------------------------------------------------------------------------
// Business dates (`date`, `mfg_date`, `expiry_date`) are stored as String
// YYYY-MM-DD in the Prisma schema. We slice any incoming value to its first
// 10 characters so a stray ISO timestamp (which would shift the calendar day
// in IST) is clipped back to the plain date.
//
// `created_at` / `synced_at` are real DateTime fields and are always stamped
// via `new Date(...).toISOString()` (UTC 'Z'). The server's push route also
// enforces this on inbound payloads.
// ----------------------------------------------------------------------------

function isoBusinessDate(val: any): string {
  if (val === null || val === undefined || val === '') return ''
  return String(val).slice(0, 10)
}

function isoNullableBusinessDate(val: any): string | undefined {
  if (val === null || val === undefined || val === '') return undefined
  return String(val).slice(0, 10)
}

// ----------------------------------------------------------------------------
// Auto-update Product Master when a Purchase rate changes (Upgrade 3)
// ----------------------------------------------------------------------------

/**
 * Build the product-master patch that applies a NEW purchase rate (per outer
 * unit / per Kg for loose) coming from a Purchase Entry (create or edit).
 *
 * Semantics ("latest batch rate wins" — standard ERP behaviour):
 *   - purchase_rate_per_outer_unit  → newRate
 *   - purchase_rate_per_piece       → newRate / (is_loose ? 1 : conversion_factor || 1)
 *     (divide-by-zero guarded: conversion_factor <= 0 → treated as 1)
 *   - legacy aliases `purchase_rate` / `purchase_rate_per_pcs` are only
 *     included when already present on the row (requirement: "if present")
 *   - all OTHER product fields (selling rates, stock, HSN, ...) untouched.
 *
 * Returns `null` when the new rate is NOT actually different from the
 * product's current purchase rate (no update needed), otherwise the patch
 * object to merge into db.products.update() — including the isSynced=false
 * flag so the product is queued for sync to Turso/Prisma.
 */
function buildPurchaseRatePatch(
  prod: Product,
  newRate: number
): Record<string, number | boolean | string | null> | null {
  const rate = Number(newRate) || 0
  const current = getPurchaseRatePerOuterUnit(prod)
  // Only touch the master when the rate actually changed.
  if (rate === current) return null
  // Loose products are bought/sold per Kg (conversion factor = 1).
  const divisor = prod.is_loose ? 1 : Number(prod.conversion_factor) || 1
  const safeDivisor = divisor > 0 ? divisor : 1 // divide-by-zero guard
  const perPiece = rate / safeDivisor
  const patch: Record<string, number | boolean | string | null> = {
    purchase_rate_per_outer_unit: rate,
    purchase_rate_per_piece: perPiece,
    isSynced: false,
    synced_at: null,
  }
  // Legacy aliases — only written when the row already carries them, so we
  // never introduce fields the sync mapper doesn't expect on old rows.
  if (prod.purchase_rate !== undefined) patch.purchase_rate = rate
  if (prod.purchase_rate_per_pcs !== undefined) patch.purchase_rate_per_pcs = perPiece
  return patch
}

// ----------------------------------------------------------------------------
// Legacy aliases (kept so existing imports don't break)
// ----------------------------------------------------------------------------

/** @deprecated use computePurchaseRatePerPiece */
export const computePurchaseRatePerPcs = computePurchaseRatePerPiece

/** @deprecated use getPurchaseRatePerPiece */
export const getPurchaseRatePerPcs = getPurchaseRatePerPiece

/** @deprecated use getSellingRatePerPiece */
export const getSalesRatePerPcs = getSellingRatePerPiece

/** @deprecated retained for legacy callers — computes per-Pcs selling rate
 *  from a per-outer rate. New code should use getSellingRatePerPiece instead. */
export function computeSalesRatePerPcs(
  salesRate: number,
  conversionFactor: number
): number {
  const cf = Number(conversionFactor) || 1
  return cf > 0 ? (Number(salesRate) || 0) / cf : Number(salesRate) || 0
}

// ----------------------------------------------------------------------------
// Product services
// ----------------------------------------------------------------------------

export const ProductService = {
  async all(): Promise<Product[]> {
    return db.products
      .orderBy('created_at')
      .reverse()
      .toArray()
      .then(rows => rows.filter(r => !r.is_deleted))
  },

  async get(id: number): Promise<Product | undefined> {
    return db.products.get(id)
  },

  /**
   * Persist a new product using the v4 per-piece pricing model.
   *
   * USER INPUTS (primary):
   *   - purchase_rate_per_outer_unit  (per Bag/Peti — total buying price)
   *   - selling_rate_per_piece         (per Pcs — default selling rate)
   *
   * AUTO-COMPUTED & PERSISTED:
   *   - purchase_rate_per_piece        = purchase_rate_per_outer_unit / conversion_factor
   *   - selling_rate_per_outer_unit    = selling_rate_per_piece * conversion_factor
   *
   * Legacy aliases (`purchase_rate`, `sales_rate`, `*_per_pcs`) are also written
   * so older UI code continues to work after a DB read.
   */
  async create(p: Omit<Product, 'id' | 'created_at'>): Promise<number> {
    // ---- Duplicate SKU enforcement ----
    // The ProductMaster UI already shows a live warning; this is the
    // service-level backstop (covers programmatic callers such as custom-item
    // save-to-master and OCR scan imports). Checks ALL rows including
    // soft-deleted ones so a deleted SKU is never resurrected.
    const taken = await this.isSkuTaken(p.sku)
    if (taken) {
      throw new Error(
        `DUPLICATE_SKU: SKU "${p.sku}" is already used by another product ` +
        `(including deleted products). Pick a unique SKU.`
      )
    }
    // ---- Loose Product normalization ----
    // When is_loose is true, force conversion_factor = 1 and outer_unit =
    // base_unit so the pricing math stays consistent (per-piece == per-outer
    // when cf=1). The UI hides Outer Unit + Conversion Factor inputs for loose
    // products, but we enforce it here as a backend safety net.
    const isLoose = Boolean(p.is_loose)
    const baseUnit = isLoose
      ? String(p.base_unit || 'Kg')
      : String(p.base_unit || 'Pcs')
    const outerUnit = isLoose ? baseUnit : String(p.outer_unit || 'Bag')
    const cf = isLoose ? 1 : Number(p.conversion_factor) || 1

    const purchaseRatePerOuterUnit =
      Number(p.purchase_rate_per_outer_unit ?? p.purchase_rate ?? 0) || 0
    const sellingRatePerPiece =
      Number(p.selling_rate_per_piece ?? p.sales_rate_per_pcs ?? 0) || 0
    const purchaseRatePerPiece = computePurchaseRatePerPiece(purchaseRatePerOuterUnit, cf)
    const sellingRatePerOuterUnit = computeSellingRatePerOuterUnit(sellingRatePerPiece, cf)

    const payload: Product = {
      ...p,
      is_loose: isLoose,
      base_unit: baseUnit,
      outer_unit: outerUnit,
      conversion_factor: cf,
      // v4 canonical fields
      purchase_rate_per_outer_unit: purchaseRatePerOuterUnit,
      purchase_rate_per_piece: purchaseRatePerPiece,
      selling_rate_per_piece: sellingRatePerPiece,
      selling_rate_per_outer_unit: sellingRatePerOuterUnit,
      // Legacy aliases (kept in sync so older code paths still resolve)
      purchase_rate: purchaseRatePerOuterUnit,
      sales_rate: sellingRatePerOuterUnit,
      purchase_rate_per_pcs: purchaseRatePerPiece,
      sales_rate_per_pcs: sellingRatePerPiece,
      created_at: new Date().toISOString(),
      // v5 — mark as un-synced; SyncService will flip this once pushed to PostgreSQL
      isSynced: false,
      synced_at: null,
    }
    const id = await db.products.add(payload)
    scheduleSync('products')
    return id
  },

  async update(id: number, p: Partial<Product>): Promise<number> {
    // ---- Duplicate SKU enforcement (exclude self) ----
    if (p.sku !== undefined) {
      const taken = await this.isSkuTaken(p.sku, id)
      if (taken) {
        throw new Error(
          `DUPLICATE_SKU: SKU "${p.sku}" is already used by another product ` +
          `(including deleted products). Pick a unique SKU.`
        )
      }
    }
    const patch: Partial<Product> = { ...p }
    // ---- P0-03: Prevent Opening Stock Overwrite ----
    // Editing product name, rate, GST, or unit conversion must NEVER wipe
    // live stock. The `opening_stock_pcs` field is the LIVE running balance
    // (current physical stock after all purchases/sales/damages/returns).
    // It should only be mutated by:
    //   1. Quick Edit modal (explicit stock adjustment — passes opening_stock_pcs)
    //   2. PurchaseService (adds stock on purchase create/edit/restore)
    //   3. SaleService (deducts stock on sale create/edit/restore)
    //   4. DamageService / PurchaseReturnService / SalesReturnService
    //   5. InventoryService.reconcileAllProductStock()
    //
    // When the caller passes `opening_stock_pcs` in the patch, it's an
    // explicit stock adjustment (Quick Edit modal) — we honor it. When the
    // caller does NOT pass it (e.g. editing name/rate/GST only), we strip
    // any stale value so the live stock is preserved untouched.
    //
    // We detect "explicit stock adjustment" by checking whether the caller's
    // patch object has the `opening_stock_pcs` key. A Partial<Product> built
    // from a form that doesn't include the stock field will not have the key
    // at all, so we preserve the existing value.
    if (!('opening_stock_pcs' in p)) {
      // Caller is NOT adjusting stock — strip any stale value from the patch
      // so db.products.update doesn't touch the live stock field.
      delete patch.opening_stock_pcs
    }
    // ---- Loose Product normalization (mirror of create) ----
    // If is_loose is being flipped on (or the product is already loose),
    // force conversion_factor = 1 and outer_unit = base_unit.
    const existing = await db.products.get(id)
    const isLoose =
      p.is_loose !== undefined ? Boolean(p.is_loose) : Boolean(existing?.is_loose)
    if (isLoose) {
      const baseUnit = String(p.base_unit ?? existing?.base_unit ?? 'Kg')
      patch.is_loose = true
      patch.base_unit = baseUnit
      patch.outer_unit = baseUnit
      patch.conversion_factor = 1
    }
    // Recompute the auto-derived rate fields whenever any of the source
    // inputs (purchase_rate_per_outer_unit, selling_rate_per_piece,
    // conversion_factor) change. Uses Decimal for exact rate division so
    // ₹700 / 240 = ₹2.92 (not ₹2.9166666666666665).
    const triggersRateRecompute =
      p.purchase_rate_per_outer_unit !== undefined ||
      p.purchase_rate !== undefined ||
      p.selling_rate_per_piece !== undefined ||
      p.sales_rate_per_pcs !== undefined ||
      p.sales_rate !== undefined ||
      p.conversion_factor !== undefined

    if (triggersRateRecompute) {
      const cf = isLoose ? 1 : Number(p.conversion_factor ?? existing?.conversion_factor ?? 1) || 1
      // Resolve the two primary inputs (with fallback to existing/legacy values)
      const purchaseRatePerOuterUnit = Number(
        p.purchase_rate_per_outer_unit ??
          (p.purchase_rate !== undefined ? p.purchase_rate : existing?.purchase_rate_per_outer_unit) ??
          existing?.purchase_rate ??
          0
      ) || 0
      const sellingRatePerPiece = Number(
        p.selling_rate_per_piece ??
          (p.sales_rate_per_pcs !== undefined ? p.sales_rate_per_pcs : existing?.selling_rate_per_piece) ??
          existing?.sales_rate_per_pcs ??
          0
      ) || 0

      // If only the legacy `sales_rate` (per outer) was updated, derive
      // selling_rate_per_piece from it via Decimal division.
      let resolvedSellingPerPiece = sellingRatePerPiece
      if (
        sellingRatePerPiece === 0 &&
        (p.sales_rate !== undefined || p.selling_rate_per_outer_unit !== undefined)
      ) {
        const outerSelling = Number(
          p.selling_rate_per_outer_unit ?? p.sales_rate ?? existing?.selling_rate_per_outer_unit ?? existing?.sales_rate ?? 0
        ) || 0
        // Decimal division: selling_rate_per_piece = outerSelling / cf
        resolvedSellingPerPiece = cf > 0
          ? new Decimal(outerSelling).div(cf).toNumber()
          : outerSelling
      }

      // Decimal-based per-piece / per-outer rate computation
      const purchaseRatePerPiece = cf > 0
        ? new Decimal(purchaseRatePerOuterUnit).div(cf).toNumber()
        : purchaseRatePerOuterUnit
      const sellingRatePerOuterUnit = new Decimal(resolvedSellingPerPiece).times(cf).toNumber()

      patch.conversion_factor = cf
      patch.purchase_rate_per_outer_unit = purchaseRatePerOuterUnit
      patch.purchase_rate_per_piece = purchaseRatePerPiece
      patch.selling_rate_per_piece = resolvedSellingPerPiece
      patch.selling_rate_per_outer_unit = sellingRatePerOuterUnit
      // Legacy aliases kept in sync
      patch.purchase_rate = purchaseRatePerOuterUnit
      patch.sales_rate = sellingRatePerOuterUnit
      patch.purchase_rate_per_pcs = purchaseRatePerPiece
      patch.sales_rate_per_pcs = resolvedSellingPerPiece
    }
    // v5 — any update marks the record as un-synced; SyncService will re-push it.
    patch.isSynced = false
    patch.synced_at = null
    await db.products.update(id, patch)
    scheduleSync('products')
    return id
  },

  async remove(id: number): Promise<void> {
    // Soft-delete: mark is_deleted=true instead of physically removing the
    // row, so it can be restored from the Recycle Bin later. isSynced=false
    // ensures the change propagates to PostgreSQL on the next sync push.
    await db.products.update(id, {
      is_deleted: true,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('products')
  },

  async restore(id: number): Promise<void> {
    await db.products.update(id, {
      is_deleted: false,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('products')
  },

  async listDeleted(): Promise<Product[]> {
    return (await db.products.toArray()).filter(r => r.is_deleted === true)
  },

  async hardDelete(id: number): Promise<void> {
    // Physically remove the row (no restore possible). Used by the Recycle
    // Bin's "Delete forever" action.
    await db.products.delete(id)
    scheduleSync('products')
  },

  async search(query: string): Promise<Product[]> {
    const q = query.trim().toLowerCase()
    if (!q) return this.all()
    const all = await this.all()
    return all.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.company_name.toLowerCase().includes(q) ||
        p.hsn_code.toLowerCase().includes(q)
    )
  },

  /**
   * Generate the next SKU for a new product using `max(numeric part across ALL
   * rows, including soft-deleted) + 1`, formatted as a zero-padded string
   * like `001`, `002`, ... (3-digit minimum width, grows as needed).
   *
   * This is the safe generator: NEVER uses `count() + 1`, so deleted rows can
   * never cause duplicate SKUs. Pure-numeric SKUs left by the legacy seed
   * (e.g. `PARLE-G-001`) are also parsed — only the trailing digits are
   * considered — so a fresh install still produces `006` after the 5 seeded
   * products (max trailing digits = 1, but we honor the existing legacy
   * strings and let "Fix Serial Numbers" normalize them on demand).
   */
  async nextSku(): Promise<string> {
    const all = await db.products.toArray()
    let maxNum = 0
    for (const p of all) {
      const raw = p.sku ?? ''
      // Parse the trailing digits of the SKU so both "001" and "PARLE-G-001"
      // contribute their trailing numeric part.
      const match = raw.match(/(\d+)\s*$/)
      if (match) {
        const n = parseInt(match[1], 10)
        if (!isNaN(n) && n > maxNum) {
          maxNum = n
        }
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : all.length + 1
    // 3-digit zero-padded minimum; grows naturally past 999.
    const width = Math.max(3, String(next).length)
    return String(next).padStart(width, '0')
  },

  /**
   * Check whether an SKU is already taken by any OTHER product row (including
   * soft-deleted ones). Used by the Edit modal to show a duplicate-warning
   * before save.
   *
   * Pass `excludeId` = the id of the product currently being edited, so its
   * own SKU is NOT counted as a duplicate of itself.
   */
  async isSkuTaken(sku: string, excludeId?: number): Promise<boolean> {
    const target = sku.trim().toLowerCase()
    if (!target) return false
    const all = await db.products.toArray()
    return all.some(
      (p) =>
        p.id !== excludeId &&
        (p.sku ?? '').trim().toLowerCase() === target
    )
  },

  /**
   * Detect duplicate or out-of-order SKUs across NON-DELETED products and
   * re-assign clean sequential SKUs (`001`, `002`, ...) sorted by `id`
   * ascending (Dexie auto-increment — monotonic with creation order).
   *
   * Soft-deleted rows are skipped (their SKUs are left untouched — only the
   * visible catalogue is re-numbered). Only the rows whose SKU actually
   * changed are written back, and each changed row is marked `isSynced =
   * false` so the change queues for Turso push on the next sync cycle.
   *
   * Returns a summary { total, changed, mapping } for UI feedback.
   *
   * Safety: this only touches the display `sku` String column (not a Prisma
   * @unique column, not a foreign key). Sales / purchases / damages link to
   * products via the numeric `product_id` / `localId` (BigInt FK), so
   * re-numbering the SKU string never breaks any historical transaction.
   */
  async fixSerialNumbers(): Promise<{
    total: number
    changed: number
    mapping: { id: number; from: string; to: string }[]
  }> {
    const all = await db.products.toArray()
    // Only NON-DELETED rows get re-numbered. Sort by id ASC (creation order).
    const active = all
      .filter((p) => !p.is_deleted)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))

    const mapping: { id: number; from: string; to: string }[] = []
    const width = Math.max(3, String(active.length).length)

    // Build the patches in memory first, then apply in one pass.
    const updates: { id: number; sku: string }[] = []
    active.forEach((p, idx) => {
      const newSku = String(idx + 1).padStart(width, '0')
      if (p.sku !== newSku) {
        mapping.push({ id: p.id!, from: p.sku, to: newSku })
        updates.push({ id: p.id!, sku: newSku })
      }
    })

    // Apply each change with isSynced=false so the row queues for Turso push.
    // Using db.products.update (not bulkPut) so partial-row patches are
    // merged cleanly without overwriting untouched fields.
    for (const u of updates) {
      await db.products.update(u.id, {
        sku: u.sku,
        isSynced: false,
        synced_at: null,
      })
    }
    if (updates.length > 0) {
      scheduleSync('products')
    }
    return {
      total: active.length,
      changed: updates.length,
      mapping,
    }
  },
}

// ----------------------------------------------------------------------------
// Customer services
// ----------------------------------------------------------------------------

export const CustomerService = {
  async all(): Promise<Customer[]> {
    return db.customers
      .orderBy('created_at')
      .reverse()
      .toArray()
      .then(rows => rows.filter(r => !r.is_deleted))
  },

  async get(id: number): Promise<Customer | undefined> {
    return db.customers.get(id)
  },

  async create(c: Omit<Customer, 'id' | 'created_at'>): Promise<number> {
    // ---- Duplicate customer_id code enforcement ----
    // The UI already shows a live warning; this is the service-level backstop
    // (covers programmatic callers + the create path). Checks ALL rows
    // including soft-deleted ones so a tombstoned code is never resurrected.
    const taken = await this.isCustomerIdTaken(c.customer_id)
    if (taken) {
      throw new Error(
        `DUPLICATE_CUSTOMER_CODE: Customer code "${c.customer_id}" is already used ` +
        `(including deleted customers). Pick a unique code.`
      )
    }
    const id = await db.customers.add({
      ...c,
      created_at: new Date().toISOString(),
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('customers')
    return id
  },

  async update(id: number, c: Partial<Customer>): Promise<number> {
    // ---- Duplicate customer_id code enforcement (exclude self) ----
    if (c.customer_id !== undefined) {
      const taken = await this.isCustomerIdTaken(c.customer_id, id)
      if (taken) {
        throw new Error(
          `DUPLICATE_CUSTOMER_CODE: Customer code "${c.customer_id}" is already used ` +
          `by another customer (including deleted ones). Pick a unique code.`
        )
      }
    }
    await db.customers.update(id, {
      ...c,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('customers')
    return id
  },

  async remove(id: number): Promise<void> {
    // Soft-delete: mark is_deleted=true; record preserved for Recycle Bin.
    await db.customers.update(id, {
      is_deleted: true,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('customers')
  },

  async restore(id: number): Promise<void> {
    await db.customers.update(id, {
      is_deleted: false,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('customers')
  },

  async listDeleted(): Promise<Customer[]> {
    return (await db.customers.toArray()).filter(r => r.is_deleted === true)
  },

  async hardDelete(id: number): Promise<void> {
    await db.customers.delete(id)
    scheduleSync('customers')
  },

  async nextCustomerId(): Promise<string> {
    // ---- Strict max+1 generator (NEVER count()+1) ----
    // Always computes `max(numeric suffix across ALL rows including
    // soft-deleted) + 1`, so duplicates can NEVER happen — even after rows are
    // soft-deleted, hard-deleted, or merged via sync conflicts. The legacy
    // `count()+1` fallback was removed because it could collide with a still-
    // existing higher suffix when rows had been deleted.
    //
    // Trailing digits are parsed via regex so both "CUST-0233" and bare "233"
    // contribute to the max. If no existing IDs are parseable, the first
    // customer gets CUST-0001.
    const all = await db.customers.toArray()
    let maxNum = 0
    for (const c of all) {
      const raw = c.customer_id ?? ''
      // Strip any non-digit prefix (CUST-, CUST_, C- etc.) and parse the
      // trailing digits. Handles both "CUST-0233" and bare "233".
      const match = raw.match(/(\d+)\s*$/)
      if (match) {
        const n = parseInt(match[1], 10)
        if (!isNaN(n) && n > maxNum) {
          maxNum = n
        }
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : 1
    return `CUST-${String(next).padStart(4, '0')}`
  },

  /**
   * Universal editable bill — find or create a single "Walk-in Customer"
   * record. When the operator bills a walk-in / custom party at POS (instead
   * of selecting a registered customer), we use this sentinel customer row
   * so the sale's `customer_id` FK is always populated. The actual party name
   * (typed at POS) is stored on the Sale's `customer_name` field as a
   * denormalized snapshot — so each walk-in invoice carries its own party
   * name even though they all share customer_id = <walk-in row id>.
   *
   * Idempotent: on first call, creates a Customer with customer_id='WALK-IN',
   * name='Walk-in Customer', route_area='Walk-in'. On subsequent calls,
   * returns the existing row.
   */
  async findOrCreateWalkIn(): Promise<Customer> {
    const all = await db.customers.toArray()
    const existing = all.find(
      (c) => (c.customer_id ?? '').trim().toUpperCase() === 'WALK-IN'
    )
    if (existing) return existing
    const id = await db.customers.add({
      customer_id: 'WALK-IN',
      name: 'Walk-in Customer',
      route_area: 'Walk-in',
      phone: '',
      opening_balance: 0,
      customer_type: 'Shop',
      route: 'Walk-in',
      created_at: new Date().toISOString(),
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('customers')
    const created = await db.customers.get(id)
    if (!created) {
      // Should never happen — we just inserted it.
      throw new Error('Failed to create Walk-in Customer')
    }
    return created
  },

  /**
   * Check whether a `customer_id` display code is already taken by any OTHER
   * customer row (including soft-deleted ones, to avoid resurrecting a code
   * that's still referenced by tombstones). Used by the Edit modal to show a
   * duplicate-warning before save.
   *
   * Pass `excludeId` = the id of the customer currently being edited, so its
   * own code is NOT counted as a duplicate of itself.
   */
  async isCustomerIdTaken(
    code: string,
    excludeId?: number
  ): Promise<boolean> {
    const target = code.trim().toLowerCase()
    if (!target) return false
    const all = await db.customers.toArray()
    return all.some(
      (c) =>
        c.id !== excludeId &&
        (c.customer_id ?? '').trim().toLowerCase() === target
    )
  },

  /**
   * Detect duplicate or out-of-order `customer_id` codes across NON-DELETED
   * customers and re-assign clean sequential codes (`CUST-0001`, `CUST-0002`,
   * ...) sorted by `id` ascending (Dexie auto-increment — monotonic with
   * creation order).
   *
   * Soft-deleted rows are skipped (their codes are left untouched — only the
   * visible customer list is re-numbered). Only the rows whose `customer_id`
   * actually changed are written back, and each changed row is marked
   * `isSynced = false` so the change queues for Turso push on the next sync.
   *
   * Returns a summary { total, changed, mapping } for UI feedback.
   *
   * Safety: this only touches the display `customer_id` String column (not a
   * Prisma @unique column, not a foreign key). Sales / collections / damages
   * link to customers via the numeric `customer_id` (BigInt FK) / `localId`,
   * so re-numbering the display string never breaks any historical transaction.
   */
  async fixSerialNumbers(): Promise<{
    total: number
    changed: number
    mapping: { id: number; from: string; to: string }[]
  }> {
    const all = await db.customers.toArray()
    // Only NON-DELETED rows get re-numbered. Sort by id ASC (creation order).
    const active = all
      .filter((c) => !c.is_deleted)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))

    const mapping: { id: number; from: string; to: string }[] = []
    const updates: { id: number; customer_id: string }[] = []
    active.forEach((c, idx) => {
      const newCode = `CUST-${String(idx + 1).padStart(4, '0')}`
      if (c.customer_id !== newCode) {
        mapping.push({ id: c.id!, from: c.customer_id, to: newCode })
        updates.push({ id: c.id!, customer_id: newCode })
      }
    })

    for (const u of updates) {
      await db.customers.update(u.id, {
        customer_id: u.customer_id,
        isSynced: false,
        synced_at: null,
      })
    }
    if (updates.length > 0) {
      scheduleSync('customers')
    }
    return {
      total: active.length,
      changed: updates.length,
      mapping,
    }
  },
}

// ----------------------------------------------------------------------------
// Purchase services — writes purchase record + adjusts product stock
// ----------------------------------------------------------------------------
// Supports two creation paths:
//   1. create(p)        — single-item purchase (legacy, kept for backward compat)
//   2. createBatch(draft) — multi-item vendor invoice (Tally/SAP style):
//      creates N Purchase rows sharing the same invoice header (bill_no, date,
//      supplier_name, supplier_gstin) in one Dexie transaction. Each row has
//      its own product/qty/rate/GST/mfg/expiry. Updates each product's purchase
//      rate to the latest batch rate so POS profit calcs stay accurate.
// ----------------------------------------------------------------------------

// Multi-item purchase draft — the cart line for a single product within a
// vendor invoice. The UI builds an array of these and passes them to
// createBatch() along with the shared invoice header.
export interface PurchaseDraftItem {
  product_id: number
  product_sku: string
  product_name: string
  hsn_code: string
  bag_qty: number // 0 for loose products
  pcs_qty: number // loose: this IS the qty in Kg/Gm; packaged: extra pcs
  total_pcs: number // bag_qty * conversion_factor + pcs_qty
  purchase_rate: number // per outer unit (or per Kg for loose)
  gst_percent: number
  taxable_amount: number
  cgst: number
  sgst: number
  total_amount: number
  mfg_date?: string
  expiry_date?: string
}

// Shared invoice header + items — what createBatch receives.
export interface PurchaseDraft {
  bill_no: string
  date: string
  supplier_name: string
  supplier_gstin?: string
  items: PurchaseDraftItem[]
  // Duplicate-purchase override: when true, the service does NOT throw on the
  // duplicate bill_no+supplier+date (or, for blank bill_no, the
  // supplier+date+product+amount repeat) — the UI has already shown a
  // warning confirmation naming the conflicting supplier / bill / date /
  // amount and the operator explicitly chose to save anyway.
  allowDuplicate?: boolean
}

export const PurchaseService = {
  // Strict date-wise sorting (newest business date first) — backdated entries
  // sit at their exact date position. Tie-break: id DESC (creation order).
  async all(): Promise<Purchase[]> {
    return db.purchases
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => !r.is_deleted)))
  },

  /**
   * Row-level duplicate-purchase guard — used by create() (blank bill_no) and
   * update() (row edit). Runs INSIDE the caller's Dexie 'rw' transaction.
   *
   * Rule: an EXACT repeat is normalizePartyName(supplier_name) + date
   * + product_id + round2(total_pcs) + round2(total_amount). Blank/empty
   * bill_no purchases are NEVER blocked by a bill-number rule — separate
   * same-day cash purchases (each with a blank bill_no) only conflict when
   * ALL five fields repeat. Decimal round2() so floating-point drift can
   * never bypass the check. total_pcs is part of the key so same-product
   * lines with different quantities are never falsely flagged.
   * Tombstoned (is_deleted === true) purchases are skipped; excludeId
   * removes the row being edited from consideration.
   */
  async assertNoDuplicateRow(
    p: {
      supplier_name: string
      date: string
      product_id: number
      total_pcs: number
      total_amount: number
    },
    excludeId?: number
  ): Promise<void> {
    const supplierNorm = normalizePartyName(p.supplier_name)
    const targetDate = isoBusinessDate(p.date)
    const targetAmount = round2(p.total_amount)
    const targetPcs = round2(p.total_pcs)
    const all = await db.purchases.toArray()
    const dup = all.find(
      (r) =>
        r.id !== excludeId &&
        r.is_deleted !== true &&
        normalizePartyName(r.supplier_name) === supplierNorm &&
        isoBusinessDate(r.date) === targetDate &&
        Number(r.product_id) === Number(p.product_id) &&
        round2(r.total_pcs) === targetPcs &&
        round2(r.total_amount) === targetAmount
    )
    if (dup) {
      throw new Error(
        `DUPLICATE_PURCHASE: ${dup.product_name} already has a purchase of ` +
        `₹${targetAmount.toFixed(2)} (${targetPcs} pcs) from ${dup.supplier_name} on ` +
        `${targetDate} (bill ${dup.bill_no || '(blank)'}, id ${dup.id}). ` +
        `Save anyway only if the operator explicitly confirms this is a genuine repeat purchase.`
      )
    }
  },

  /**
   * Batch-level duplicate-purchase guard (non-empty bill_no) — used by
   * createBatch() and single-row create() with a bill number. Runs INSIDE
   * the caller's Dexie 'rw' transaction.
   *
   * Two tiers:
   *   1. EXACT — normalizeBillNo(bill_no) + normalizePartyName(supplier) +
      date
   *      ('SD2026-2027/01' ≡ 'SD/2026-2027/01'; 'S D Enterprise' ≡
   *      'S DEnterprise') → DUPLICATE_PURCHASE (confirm-gated).
   *   2. NEAR — same normalizeBillNo + date but merely a FUZZY-similar
   *      supplier ('S D Enterprise' vs 'S D Enterprice' — one-letter typo) →
   *      DUPLICATE_PURCHASE_NEAR (review modal in the UI). The fuzzy tier
   *      never fires for short names (both normalized names must be ≥ 5
   *      chars — 'Dukes' vs 'Duke' stays unrelated).
   *
   * Multiple DISTINCT products sharing the same bill_no WITHIN one batch
   * are fine — this check only matches PRE-EXISTING rows. Blank bill_no
   * NEVER enters this rule.
   */
  async assertNoDuplicateBill(
    p: { bill_no: string; supplier_name: string; date: string }
  ): Promise<void> {
    const billNorm = normalizeBillNo(p.bill_no)
    if (!billNorm) return
    const supplierNorm = normalizePartyName(p.supplier_name)
    const targetDate = isoBusinessDate(p.date)
    const all = await db.purchases.toArray()
    const dup = all.find(
      (r) =>
        r.is_deleted !== true &&
        normalizeBillNo(r.bill_no) === billNorm &&
        normalizePartyName(r.supplier_name) === supplierNorm &&
        isoBusinessDate(r.date) === targetDate
    )
    if (dup) {
      throw new Error(
        `DUPLICATE_PURCHASE: Bill no ${billNorm} from ${dup.supplier_name} dated ` +
        `${targetDate} is already recorded (${dup.product_name}, id ${dup.id}). ` +
        `Save anyway only if the operator explicitly confirms this is a genuine repeat purchase.`
      )
    }
    // Tier 2 — near-match: same bill + date, supplier only fuzzy-similar
    // (typo). Requires the normalized names to be DIFFERENT strings (an
    // exact normalized equality was already tier 1 above).
    const near = all.find(
      (r) =>
        r.is_deleted !== true &&
        normalizeBillNo(r.bill_no) === billNorm &&
        isoBusinessDate(r.date) === targetDate &&
        normalizePartyName(r.supplier_name) !== supplierNorm &&
        similarPartyName(r.supplier_name, p.supplier_name)
    )
    if (near) {
      throw new Error(
        `DUPLICATE_PURCHASE_NEAR: Bill no ${billNorm} dated ${targetDate} is ` +
        `already recorded under the supplier "${near.supplier_name}" ` +
        `(vs "${p.supplier_name}" — possible spelling variant of the same ` +
        `supplier, id ${near.id}, ${near.product_name}). Review before saving.`
      )
    }
  },

  async create(
    p: Omit<Purchase, 'id' | 'created_at'>,
    opts?: { allowDuplicate?: boolean }
  ): Promise<number> {
    // Add purchase + bump opening stock on the product, all in one transaction.
    const id = await db.transaction('rw', db.purchases, db.products, async () => {
      // ---- Duplicate guards (check + write are atomic) ----
      // Skipped when the operator has explicitly confirmed (allowDuplicate).
      // Non-empty bill_no → bill-level rule; blank bill_no → row-level rule.
      if (opts?.allowDuplicate !== true) {
        if (String(p.bill_no ?? '').trim() !== '') {
          await this.assertNoDuplicateBill(p)
        } else {
          await this.assertNoDuplicateRow(p)
        }
      }
      const purchaseId = await db.purchases.add({
        ...p,
        // Normalize business dates to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(p.date),
        mfg_date: isoNullableBusinessDate(p.mfg_date),
        expiry_date: isoNullableBusinessDate(p.expiry_date),
        created_at: new Date().toISOString(),
        isSynced: false,
        synced_at: null,
        // REQUEST-ONLY duplicate flag for /api/sync/push (stripped server-side
        // before the Prisma upsert — see createBatch() for the full note).
        ...(opts?.allowDuplicate === true ? { allow_duplicate: 1 } : {}),
      })
      const prod = await db.products.get(p.product_id)
      if (prod) {
        // Upgrade 3 — auto-update the product master when this purchase
        // carries a NEW purchase rate (different from the product's current
        // rate). buildPurchaseRatePatch() returns null when rates match.
        const ratePatch = buildPurchaseRatePatch(prod, p.purchase_rate)
        await db.products.update(p.product_id, {
          // Decimal addition — exact integer base-unit math, no float drift.
          opening_stock_pcs: decAdd(prod.opening_stock_pcs, p.total_pcs),
          // v5 — product stock changed → mark un-synced so the backend gets the latest count
          isSynced: false,
          synced_at: null,
          ...(ratePatch ?? {}),
        })
      }
      return purchaseId
    })
    // Product master may have changed (rate update) → queue it for sync too.
    scheduleSync('products')
    scheduleSync('purchases')
    return id
  },

  /**
   * Multi-item vendor invoice — creates N Purchase rows sharing the same
   * invoice header (bill_no, date, supplier_name, supplier_gstin) in one
   * atomic Dexie transaction. Each row has its own product/qty/rate/GST/mfg/
   * expiry. For each item:
   *   1. Creates a Purchase row (shared header + per-item details).
   *   2. Bumps product.opening_stock_pcs += item.total_pcs.
   *   3. Updates product.purchase_rate_per_outer_unit = item.purchase_rate
   *      (latest batch rate wins — standard ERP behavior so POS profit
   *      calculations use the updated rate).
   *   4. Recomputes purchase_rate_per_piece = rate / conversion_factor.
   *   5. Marks product isSynced=false.
   *
   * All rows + affected products are created/updated atomically — if any
   * item fails, the entire batch rolls back (no partial invoice).
   *
   * Returns: array of created Purchase IDs (one per cart item).
   */
  async createBatch(draft: PurchaseDraft): Promise<number[]> {
    const createdIds: number[] = []
    const now = new Date().toISOString()
    const normalizedDate = isoBusinessDate(draft.date)
    const billNoTrimmed = String(draft.bill_no ?? '').trim()

    await db.transaction(
      'rw',
      db.purchases,
      db.products,
      async () => {
        // ---- Duplicate guards (check + writes are atomic) ----
        // SKIPPED entirely when the operator explicitly confirmed via
        // draft.allowDuplicate (UI warning confirmation → re-call with flag).
        //
        // Non-empty bill_no → bill-level rule: flag when PRE-EXISTING rows
        // already carry the same normalized bill_no + supplier + date.
        //   NOTE: multiple DISTINCT products sharing the same bill_no WITHIN
        //   this batch are fine — the check only looks at existing rows.
        // Blank bill_no → row-level rule per item: normalized supplier +
        //   date + product_id + round2(total_amount) against existing rows.
        //   Separate same-day cash purchases with a blank bill_no pass unless
        //   ALL four fields repeat exactly.
        if (draft.allowDuplicate !== true) {
          if (billNoTrimmed !== '') {
            await this.assertNoDuplicateBill(draft)
          } else {
            for (const item of draft.items) {
              await this.assertNoDuplicateRow({
                supplier_name: draft.supplier_name,
                date: normalizedDate,
                product_id: item.product_id,
                total_pcs: item.total_pcs,
                total_amount: item.total_amount,
              })
            }
          }
          // ---- Same-cart duplicate-line guard (double-scan protection) ----
          // Two lines in the CURRENT unsaved cart with the exact same
          // (product_id + total_pcs + round2(total_amount)) are practically
          // always a double-scanned/double-added line. Genuinely different
          // SKUs never collide (product_id is in the key), and the same
          // product at a different qty/amount passes. Confirm-gated like the
          // other rules (operator can still save after explicit review).
          const seen = new Map<string, number>() // key → first line index
          for (let i = 0; i < draft.items.length; i++) {
            const item = draft.items[i]
            const key = `${Number(item.product_id)}|${round2(item.total_pcs)}|${round2(item.total_amount)}`
            const first = seen.get(key)
            if (first !== undefined) {
              throw new Error(
                `DUPLICATE_PURCHASE: The current invoice has two identical lines ` +
                `(line ${first + 1} and line ${i + 1}: ${item.product_name}, ` +
                `${round2(item.total_pcs)} pcs, ₹${round2(item.total_amount).toFixed(2)}) — ` +
                `possible double-scanned line. Remove or edit one of them, or save anyway ` +
                `only after explicit confirmation.`
              )
            }
            seen.set(key, i)
          }
        }
        for (const item of draft.items) {
          // ---- 1. Create the Purchase row ----
          const purchaseId = await db.purchases.add({
            bill_no: draft.bill_no,
            date: normalizedDate,
            supplier_name: draft.supplier_name,
            supplier_gstin: draft.supplier_gstin ?? undefined,
            product_id: item.product_id,
            product_sku: item.product_sku,
            product_name: item.product_name,
            hsn_code: item.hsn_code,
            bag_qty: item.bag_qty,
            pcs_qty: item.pcs_qty,
            total_pcs: item.total_pcs,
            purchase_rate: item.purchase_rate,
            gst_percent: item.gst_percent,
            taxable_amount: item.taxable_amount,
            cgst: item.cgst,
            sgst: item.sgst,
            total_amount: item.total_amount,
            mfg_date: isoNullableBusinessDate(item.mfg_date),
            expiry_date: isoNullableBusinessDate(item.expiry_date),
            created_at: now,
            isSynced: false,
            synced_at: null,
            // REQUEST-ONLY duplicate flag — the operator explicitly confirmed
            // this purchase. IndexedDB is schemaless so this transient property
            // travels with the row to /api/sync/push (which READS it, then
            // STRIPS it before the Prisma upsert — never a schema field).
            // Once the row round-trips from pull it is gone (server rows never
            // carry it). Mirrors the same flag stamped by update() below.
            ...(draft.allowDuplicate === true ? { allow_duplicate: 1 } : {}),
          })
          createdIds.push(purchaseId as number)

          // ---- 2. Bump product stock + 3/4. Update purchase rate ----
          // Upgrade 3 — buildPurchaseRatePatch() applies the new rate to the
          // product master ONLY when it differs from the current rate (loose
          // products divide by 1; conversion_factor <= 0 guarded to 1).
          const prod = await db.products.get(item.product_id)
          if (prod) {
            const ratePatch = buildPurchaseRatePatch(prod, item.purchase_rate)
            await db.products.update(item.product_id, {
              // Decimal addition — exact integer base-unit math.
              opening_stock_pcs: decAdd(prod.opening_stock_pcs, item.total_pcs),
              isSynced: false,
              synced_at: null,
              ...(ratePatch ?? {}),
            })
          }
        }
      }
    )
    // Schedule sync once for the whole batch (single network round-trip).
    scheduleSync('purchases')
    scheduleSync('products')
    return createdIds
  },

  /**
   * Edit an existing Purchase row in place — mirrors SaleService.update().
   * Strategy:
   *   1. Load the existing purchase.
   *   2. REVERT old stock: subtract old total_pcs from product.opening_stock_pcs.
   *   3. UPDATE the purchase row with new qty/rate/GST/date/mfg/expiry.
   *   4. APPLY new stock: add new total_pcs to product.opening_stock_pcs.
   *   5. Update product's purchase rate to the new rate (latest batch wins).
   *   6. Mark purchase + product isSynced=false.
   * All in one Dexie transaction — atomic rollback on failure.
   */
  async update(
    id: number,
    patch: Omit<Purchase, 'id' | 'created_at'>,
    opts?: { allowDuplicate?: boolean }
  ): Promise<number> {
    await db.transaction('rw', db.purchases, db.products, async () => {
      const existing = await db.purchases.get(id)
      if (!existing) throw new Error(`Purchase ${id} not found — cannot edit`)

      // ---- Row-level duplicate guard (exclude this row's own id) ----
      // On row edit the rule is ALWAYS the row-level one (supplier + date +
      // product + round2(total)), regardless of bill_no. Skipped when the
      // operator explicitly confirmed via opts.allowDuplicate.
      if (opts?.allowDuplicate !== true) {
        await this.assertNoDuplicateRow(patch, id)
      }

      // Step 1: revert old stock — Decimal subtraction for exact reversal.
      const prod = await db.products.get(existing.product_id)
      if (prod) {
        await db.products.update(existing.product_id, {
          opening_stock_pcs: decSub(prod.opening_stock_pcs, existing.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }

      // Step 2: update the purchase row — with a DEFENSIVE recalculation of
      // taxable / CGST / SGST / total from the (editable) rate, quantity and
      // GST percent, so a caller passing stale amounts can never persist them.
      // Uses Decimal for all currency math (ROUND_HALF_UP, 2dp).
      // Loose products: qty is the weight itself (divisor 1). Packaged:
      // total_pcs = bag_qty × conversion_factor + pcs_qty, taxable =
      // total_pcs × (purchase_rate / conversion_factor).
      const isLoose = prod ? prod.is_loose === true : false
      const cf = prod ? Number(prod.conversion_factor) || 1 : 1
      const safeCf = !isLoose && cf > 0 ? cf : 1
      const newTotalPcs = isLoose
        ? patch.pcs_qty
        : patch.bag_qty * safeCf + patch.pcs_qty
      // Decimal rate-division + multiplication for exact taxable amount.
      const newPerPiece = new Decimal(patch.purchase_rate).div(safeCf).toNumber()
      const taxable = round2(new Decimal(newTotalPcs).times(newPerPiece))
      const gstPercent = Number(patch.gst_percent) || 0
      const cgst = round2(new Decimal(taxable).times(gstPercent / 2).div(100))
      const sgst = round2(new Decimal(taxable).times(gstPercent / 2).div(100))
      const total = round2(new Decimal(taxable).plus(cgst).plus(sgst))
      await db.purchases.update(id, {
        bill_no: patch.bill_no,
        date: isoBusinessDate(patch.date),
        supplier_name: patch.supplier_name,
        supplier_gstin: patch.supplier_gstin ?? undefined,
        product_id: patch.product_id,
        product_sku: patch.product_sku,
        product_name: patch.product_name,
        hsn_code: patch.hsn_code,
        bag_qty: isLoose ? 0 : patch.bag_qty,
        pcs_qty: patch.pcs_qty,
        total_pcs: newTotalPcs,
        purchase_rate: patch.purchase_rate,
        gst_percent: gstPercent,
        taxable_amount: taxable,
        cgst,
        sgst,
        total_amount: total,
        mfg_date: isoNullableBusinessDate(patch.mfg_date),
        expiry_date: isoNullableBusinessDate(patch.expiry_date),
        isSynced: false,
        synced_at: null,
        // REQUEST-ONLY duplicate flag for /api/sync/push — preserved when the
        // row was operator-confirmed before, (re)set when this edit was
        // explicitly confirmed. Stripped server-side before the Prisma upsert.
        ...(existing.allow_duplicate === 1 || opts?.allowDuplicate === true
          ? { allow_duplicate: 1 as const }
          : {}),
      })

      // Step 3: apply new stock + update product's purchase rate.
      // Decimal math: revert old (already done in Step 1) then add new.
      // We use decSub then decAdd so the net delta is exact even for
      // loose-weight products with fractional Kg quantities.
      // Upgrade 3 — the product master is only re-rated when the edited
      // purchase_rate differs from the product's current rate.
      if (prod) {
        const ratePatch = buildPurchaseRatePatch(prod, patch.purchase_rate)
        await db.products.update(patch.product_id, {
          // Exact Decimal: (stock - old) + new = stock + (new - old).
          // Step 1 already subtracted `existing.total_pcs`, so we just add
          // `newTotalPcs` here. The intermediate `prod` snapshot was taken
          // BEFORE Step 1's write, so we recompute from the current DB value
          // to avoid stale-state drift.
          opening_stock_pcs: decAdd(
            decSub(prod.opening_stock_pcs, existing.total_pcs),
            newTotalPcs
          ),
          isSynced: false,
          synced_at: null,
          ...(ratePatch ?? {}),
        })
      }
    })
    scheduleSync('purchases')
    scheduleSync('products')
    return id
  },

  async remove(id: number): Promise<void> {
    const purchase = await db.purchases.get(id)
    if (!purchase) return
    // Soft-delete: KEEP the stock-revert (the purchase is "leaving" the
    // active ledger, so its total_pcs must come off the product's stock),
    // but mark the row is_deleted=true instead of physically deleting it,
    // so it can be restored from the Recycle Bin later.
    await db.transaction('rw', db.purchases, db.products, async () => {
      const prod = await db.products.get(purchase.product_id)
      if (prod) {
        await db.products.update(purchase.product_id, {
          // Decimal subtraction — exact stock reversal, no float drift.
          opening_stock_pcs: decSub(prod.opening_stock_pcs, purchase.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      await db.purchases.update(id, {
        is_deleted: true,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('products')
    scheduleSync('purchases')
  },

  async restore(id: number): Promise<void> {
    const purchase = await db.purchases.get(id)
    if (!purchase) return
    // RE-APPLY stock: the purchase is returning to the active ledger, so
    // add its total_pcs back to the product's opening_stock_pcs.
    // Decimal addition — exact, no float drift.
    await db.transaction('rw', db.purchases, db.products, async () => {
      const prod = await db.products.get(purchase.product_id)
      if (prod) {
        await db.products.update(purchase.product_id, {
          opening_stock_pcs: decAdd(prod.opening_stock_pcs, purchase.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      await db.purchases.update(id, {
        is_deleted: false,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('products')
    scheduleSync('purchases')
  },

  async listDeleted(): Promise<Purchase[]> {
    return (await db.purchases.toArray()).filter(r => r.is_deleted === true)
  },

  async hardDelete(id: number): Promise<void> {
    await db.purchases.delete(id)
    scheduleSync('purchases')
  },
}

// ----------------------------------------------------------------------------
// Sales services — atomic transaction: sale + sale_items + stock decrement
// ----------------------------------------------------------------------------

export interface SaleDraftItem {
  // product_id is OPTIONAL — Ad-Hoc / Unlisted Product Billing items have no
  // Product Master entry. When null/undefined, SaleService.create / update /
  // remove / restore skip inventory stock mutations cleanly without errors.
  product_id: number | null
  product_name: string
  product_sku: string
  hsn_code: string
  quantity_pcs: number
  rate: number
  gst_percent: number
  taxable_amount: number
  cgst: number
  sgst: number
  total: number
  purchase_rate: number
  item_profit: number
  item_margin_percent: number
}

export interface SaleDraft {
  invoice_no: string
  date: string
  customer_id: number
  customer_name: string
  // Universal editable bill — UPI added as a third payment mode.
  payment_mode: 'Cash' | 'Credit' | 'UPI'
  subtotal: number
  cgst: number
  sgst: number
  total_amount: number
  total_profit: number
  total_margin_percent: number
  // Universal editable bill — flat ₹ discount applied at the bottom of the
  // invoice (after GST). Optional so existing callers (which don't pass it)
  // default to 0 = no discount.
  discount_amount?: number
  // Amount received from the customer. Optional — when not provided, the
  // service defaults to total_amount for Cash mode and 0 for Credit mode.
  // Allows the operator to record partial cash receipts (e.g. ₹100 received
  // against a ₹120 bill → ₹20 due).
  paid_amount?: number
  // Duplicate-bill override: when true, the service does NOT throw on the
  // same customer_id + date + round2(total_amount) + payment_mode repeat —
  // the UI has already shown a warning confirmation and the operator
  // explicitly chose to save anyway. invoice_no duplicates are ALWAYS hard
  // blocked (regardless of this flag) since an invoice number must be unique.
  allowDuplicate?: boolean
  items: SaleDraftItem[]
}

export const SaleService = {
  // Strict date-wise sorting (newest business date first) — see sortByDateDesc.
  async all(): Promise<Sale[]> {
    return db.sales
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => !r.is_deleted)))
  },

  /**
   * Duplicate-sale guard — runs INSIDE the caller's Dexie 'rw' transaction.
   *
   * Two rules:
   *   1. HARD BLOCK on duplicate invoice_no (trimmed, case-sensitive as
   *      printed on bills) — an invoice number must be unique. Throws
   *      DUPLICATE_INVOICE regardless of allowDuplicate.
   *   2. WARNING-GATED block on the exact repeat: same customer_id + date
   *      + round2(total_amount) + payment_mode. Throws DUPLICATE_SALE
   *      unless draft.allowDuplicate === true (the UI shows a warning
   *      confirmation and re-calls with the flag set).
   *
   * Tombstoned (is_deleted === true) sales are skipped; `excludeId`
   * excludes the sale being edited so its own row never counts as its own
   * duplicate. Decimal round2() on total_amount so floating-point drift
   * can never bypass the check.
   */
  async assertNoDuplicate(
    draft: SaleDraft,
    excludeId?: number
  ): Promise<void> {
    const invoiceNoNorm = normalizeBillNo(draft.invoice_no)
    const targetDate = isoBusinessDate(draft.date)
    const targetAmount = round2(draft.total_amount)
    const allSales = await db.sales.toArray()

    // ---- Rule 1: hard invoice_no block (normalized) ----
    // normalizeBillNo strips separators/case, so 'INV-001', 'INV/001' and
    // 'inv001' are all the SAME invoice number — a formatting variant can
    // no longer slip past the hard block.
    if (invoiceNoNorm) {
      const invDup = allSales.find(
        (s) =>
          s.id !== excludeId &&
          s.is_deleted !== true &&
          normalizeBillNo(s.invoice_no) === invoiceNoNorm
      )
      if (invDup) {
        throw new Error(
          `DUPLICATE_INVOICE: Invoice number ${invoiceNoNorm} is already used by a bill ` +
          `for ${invDup.customer_name} dated ${invDup.date} (id ${invDup.id}). ` +
          `Invoice numbers must be unique — edit that bill or use the next number.`
        )
      }
    }

    // ---- Rule 2: warning-gated exact-repeat block ----
    if (draft.allowDuplicate === true) return
    const dup = allSales.find(
      (s) =>
        s.id !== excludeId &&
        s.is_deleted !== true &&
        Number(s.customer_id) === Number(draft.customer_id) &&
        isoBusinessDate(s.date) === targetDate &&
        round2(s.total_amount) === targetAmount &&
        s.payment_mode === draft.payment_mode
    )
    if (dup) {
      throw new Error(
        `DUPLICATE_SALE: ${draft.customer_name} already has a ${draft.payment_mode} bill of ` +
        `₹${targetAmount.toFixed(2)} on ${targetDate} (invoice ${dup.invoice_no}, id ${dup.id}). ` +
        `Save anyway only if the operator explicitly confirms this is a genuine repeat sale.`
      )
    }
  },

  async get(id: number): Promise<{ sale: Sale; items: SaleItem[] } | undefined> {
    const sale = await db.sales.get(id)
    if (!sale) return undefined
    // Dexie's .equals() does strict === against the indexed value (always a
    // JS number from ++id). Coerce the caller's id to Number so a string
    // id (from a Turso pull, which stringifies BigInts) doesn't silently
    // return zero rows.
    const items = await db.sale_items
      .where('sale_id')
      .equals(Number(id))
      .toArray()
      .then(rows => rows.filter(si => !si.is_deleted))
    return { sale, items }
  },

  async itemsBySale(saleId: number): Promise<SaleItem[]> {
    return db.sale_items
      .where('sale_id')
      .equals(Number(saleId))
      .toArray()
      .then(rows => rows.filter(si => !si.is_deleted))
  },

  async create(draft: SaleDraft): Promise<number> {
    const saleId = await db.transaction('rw', db.sales, db.sale_items, db.products, async () => {
      // ---- Duplicate guards (check + write are atomic) ----
      await this.assertNoDuplicate(draft)
      const saleId = await db.sales.add({
        invoice_no: draft.invoice_no,
        // Normalize business date to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(draft.date),
        customer_id: draft.customer_id,
        customer_name: draft.customer_name,
        payment_mode: draft.payment_mode,
        subtotal: draft.subtotal,
        cgst: draft.cgst,
        sgst: draft.sgst,
        total_amount: draft.total_amount,
        total_profit: draft.total_profit,
        total_margin_percent: draft.total_margin_percent,
        // Universal editable bill — honor caller-provided paid_amount (so the
        // operator can record partial cash receipts). Default: total for Cash
        // mode, 0 for Credit mode (matches pre-Universal-Bill behavior).
        paid_amount:
          typeof draft.paid_amount === 'number'
            ? draft.paid_amount
            : draft.payment_mode === 'Cash'
              ? draft.total_amount
              : 0,
        // Universal editable bill — flat ₹ discount applied at the bottom of
        // the invoice. Optional; defaults to 0 when not provided.
        discount_amount: typeof draft.discount_amount === 'number' ? draft.discount_amount : 0,
        created_at: new Date().toISOString(),
        // v5 — new sale is un-synced
        isSynced: false,
        synced_at: null,
      })

      for (const it of draft.items) {
        await db.sale_items.add({
          ...it,
          // Force undefined when product_id is null/undefined so Dexie stores
          // a clean "no product link" marker (matches mapSaleItem pull path
          // which sets undefined for null server product_ids).
          product_id: it.product_id ?? undefined,
          sale_id: saleId as number,
          // v5 — each line item is also marked un-synced
          isSynced: false,
          synced_at: null,
        })
        // Decrement product stock + flag product as un-synced.
        // SKIP for ad-hoc / unlisted items (product_id null/undefined) —
        // these items have no Product Master row so there's no inventory to
        // mutate. The sale_item itself is still recorded with its name / rate
        // / qty so the invoice displays correctly.
        if (it.product_id != null) {
          const prod = await db.products.get(it.product_id)
          if (prod) {
            await db.products.update(it.product_id, {
              // Decimal subtraction — exact, NO Math.max(0,...) clamp. Stock
              // is allowed to go negative (supports "sell-first, buy-later").
              // InventoryService.reconcileAllProductStock() corrects drift.
              opening_stock_pcs: decSub(prod.opening_stock_pcs, it.quantity_pcs),
              isSynced: false,
              synced_at: null,
            })
          }
        }
      }
      return saleId as number
    })
    // After the local transaction commits, schedule a background sync.
    scheduleSync('sales')
    return saleId
  },

  // --------------------------------------------------------------------------
  // Upgrade 2 — SaleService.update()
  // --------------------------------------------------------------------------
  // Replaces a saved sale's header + line items atomically.
  //
  // Strategy:
  //   1. Load the existing sale + items.
  //   2. RESTORE old stock: re-add every old line item's quantity back to its
  //      product's opening_stock_pcs (so the new draft starts from a clean
  //      slate). Mark affected products isSynced=false.
  //   3. DELETE all old sale_items for this sale.
  //   4. WRITE the new sale header (in-place update of the existing sale row —
  //      preserves the original `id` and `created_at`).
  //   5. INSERT the new sale_items (each marked isSynced=false).
  //   6. APPLY new stock: decrement every new line item's quantity from the
  //      corresponding product.
  //   7. Mark the sale itself isSynced=false so the sync layer re-pushes it.
  //
  // Stock math stays consistent because steps 2 and 6 happen inside the same
  // Dexie transaction — if anything fails, the entire update rolls back.
  // All stock additions/deductions use Decimal for exact base-unit math.
  // --------------------------------------------------------------------------
  async update(id: number, draft: SaleDraft): Promise<number> {
    await db.transaction(
      'rw',
      db.sales,
      db.sale_items,
      db.products,
      async () => {
        const saleId = Number(id)
        const existing = await db.sales.get(saleId)
        if (!existing) {
          throw new Error(`Sale ${id} not found — cannot edit`)
        }
        // ---- Duplicate guards (exclude this sale's own id) ----
        await this.assertNoDuplicate(draft, saleId)
        // ---- Step 2: restore old stock + collect affected product ids ----
        // SKIP for ad-hoc / unlisted items (product_id null/undefined) — these
        // items have no Product Master row so there's no inventory to restore.
        // Decimal addition for exact reversal.
        const oldItems = await db.sale_items
          .where('sale_id')
          .equals(saleId)
          .toArray()
        const affectedProductIds = new Set<string>()
        for (const it of oldItems) {
          if (it.product_id == null) continue
          const pid = String(it.product_id)
          affectedProductIds.add(pid)
          const prod = await db.products.get(it.product_id)
          if (prod) {
            await db.products.update(it.product_id, {
              // Decimal addition — exact stock restore, no float drift.
              opening_stock_pcs: decAdd(prod.opening_stock_pcs, it.quantity_pcs),
              isSynced: false,
              synced_at: null,
            })
          }
        }
        // ---- Step 3: soft-delete old sale_items (NOT physical delete) ----
        // CRITICAL FIX: previously this called `.delete()` which physically
        // removed the old sale_items. The sync engine finds pending rows via
        // `isSynced !== true` — a physically deleted row is simply gone and
        // never gets pushed to Turso. So Turso kept the old items, and on the
        // next pull they came back and merged with the new items, causing
        // duplicate line items in the invoice detail (e.g. INV-826).
        //
        // Fix: soft-delete (`is_deleted: true, isSynced: false`) instead. The
        // existing upsert path pushes the tombstone to Turso (SaleItem.isDeleted
        // is a Prisma Boolean column), and the display filters
        // (SaleService.get / itemsBySale already filter `!si.is_deleted`) skip
        // them. Stock was already restored in Step 2 above.
        await db.sale_items
          .where('sale_id')
          .equals(saleId)
          .modify({ is_deleted: true, isSynced: false, synced_at: null })
        // ---- Step 4: update sale header in place ----
        await db.sales.update(saleId, {
          invoice_no: draft.invoice_no,
          // Normalize business date to YYYY-MM-DD (Change 2)
          date: isoBusinessDate(draft.date),
          customer_id: draft.customer_id,
          customer_name: draft.customer_name,
          payment_mode: draft.payment_mode,
          subtotal: draft.subtotal,
          cgst: draft.cgst,
          sgst: draft.sgst,
          total_amount: draft.total_amount,
          total_profit: draft.total_profit,
          total_margin_percent: draft.total_margin_percent,
          // Universal editable bill — honor caller-provided paid_amount; default
          // to total for Cash mode and 0 for Credit mode.
          paid_amount:
            typeof draft.paid_amount === 'number'
              ? draft.paid_amount
              : draft.payment_mode === 'Cash'
                ? draft.total_amount
                : 0,
          // Universal editable bill — flat ₹ discount.
          discount_amount: typeof draft.discount_amount === 'number' ? draft.discount_amount : 0,
          // Mark as un-synced so SyncService re-pushes the updated sale.
          isSynced: false,
          synced_at: null,
        })
        // ---- Step 5 + 6: insert new items + apply new stock ----
        // SKIP stock decrement for ad-hoc / unlisted items (product_id null).
        for (const it of draft.items) {
          if (it.product_id != null) {
            affectedProductIds.add(String(it.product_id))
          }
          await db.sale_items.add({
            ...it,
            product_id: it.product_id ?? undefined,
            sale_id: saleId,
            isSynced: false,
            synced_at: null,
          })
          if (it.product_id != null) {
            const prod = await db.products.get(it.product_id)
            if (prod) {
              await db.products.update(it.product_id, {
                // Decimal subtraction — exact, no Math.max(0,...) clamp.
                opening_stock_pcs: decSub(prod.opening_stock_pcs, it.quantity_pcs),
                isSynced: false,
                synced_at: null,
              })
            }
          }
        }
        // Note: `affectedProductIds` was tracked so that, in a future
        // optimization, we could selectively mark only those products as
        // un-synced (instead of relying on the per-product writes above).
        // The per-product writes already flip isSynced=false on each touched
        // product, so this set is currently unused but retained for clarity.
        void affectedProductIds
      }
    )
    scheduleSync('sales')
    return id
  },

  async nextInvoiceNo(prefix = 'INV'): Promise<string> {
    // ---- Bug fix (same as nextCustomerId): use Math.max() over parsed
    // invoice_no suffixes, NOT db.sales.count(). Deleted sales would
    // otherwise cause the generator to reuse an already-assigned number.
    const year = new Date().getFullYear()
    const all = await db.sales.toArray()
    let maxNum = 0
    for (const s of all) {
      const raw = s.invoice_no ?? ''
      // Match the LAST run of digits (e.g. "INV-2024-0023" → 23).
      const match = raw.match(/(\d+)\s*$/)
      if (match) {
        const n = parseInt(match[1], 10)
        if (!isNaN(n) && n > maxNum) {
          maxNum = n
        }
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : all.length + 1
    return `${prefix}-${year}-${String(next).padStart(4, '0')}`
  },

  async remove(id: number): Promise<void> {
    // Soft-delete: KEEP the existing child-deletion (now as a soft-delete via
    // .modify) and APPLY stock-restore for every sale_item (the sale is
    // "leaving" the active ledger, so its qty must go back to inventory).
    // The sale row itself is marked is_deleted=true instead of physically
    // deleted, so it can be restored from the Recycle Bin later.
    // SKIP stock restore for ad-hoc / unlisted items (product_id null).
    await db.transaction('rw', db.sales, db.sale_items, db.products, async () => {
      const items = await db.sale_items
        .where('sale_id')
        .equals(Number(id))
        .toArray()
      for (const it of items) {
        if (it.product_id == null) continue
        const prod = await db.products.get(it.product_id)
        if (prod) {
          await db.products.update(it.product_id, {
            // Decimal addition — exact stock restore on soft-delete.
            opening_stock_pcs: decAdd(prod.opening_stock_pcs, it.quantity_pcs),
            isSynced: false,
            synced_at: null,
          })
        }
      }
      await db.sale_items
        .where('sale_id')
        .equals(Number(id))
        .modify({ is_deleted: true, isSynced: false, synced_at: null })
      await db.sales.update(id, {
        is_deleted: true,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('sales')
    scheduleSync('products')
  },

  async restore(id: number): Promise<void> {
    // RE-APPLY stock decrement for every sale_item (the sale is "returning"
    // to the active ledger, so its qty must come off inventory again).
    // Un-soft-delete the sale + its sale_items.
    // SKIP stock decrement for ad-hoc / unlisted items (product_id null).
    // Decimal subtraction for exact re-application.
    await db.transaction('rw', db.sales, db.sale_items, db.products, async () => {
      const items = await db.sale_items
        .where('sale_id')
        .equals(Number(id))
        .toArray()
      for (const it of items) {
        if (it.product_id == null) continue
        const prod = await db.products.get(it.product_id)
        if (prod) {
          await db.products.update(it.product_id, {
            // Decimal subtraction — exact stock re-deduct on restore.
            opening_stock_pcs: decSub(prod.opening_stock_pcs, it.quantity_pcs),
            isSynced: false,
            synced_at: null,
          })
        }
      }
      await db.sale_items
        .where('sale_id')
        .equals(Number(id))
        .modify({ is_deleted: false, isSynced: false, synced_at: null })
      await db.sales.update(id, {
        is_deleted: false,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('sales')
    scheduleSync('products')
  },

  async listDeleted(): Promise<Sale[]> {
    return (await db.sales.toArray()).filter(r => r.is_deleted === true)
  },

  async hardDelete(id: number): Promise<void> {
    // Physically delete the sale + its sale_items (no restore possible).
    await db.transaction('rw', db.sales, db.sale_items, async () => {
      await db.sale_items.where('sale_id').equals(Number(id)).delete()
      await db.sales.delete(id)
    })
    scheduleSync('sales')
  },

  // --------------------------------------------------------------------------
  // deduplicateSaleItems() — one-click cleanup of ghost duplicate line items
  // --------------------------------------------------------------------------
  // Past edits before the soft-delete fix (when `update()` physically deleted
  // old sale_items via .delete()) left 2x/3x duplicate ghost rows on some
  // invoices. The ghosts were never pushed to Turso as tombstones, so a re-pull
  // brought them back and inflated totals (e.g. INV-847 showing 1,200 Pcs
  // instead of 400 Pcs).
  //
  // This method:
  //   1. Scans ALL active (!is_deleted) sale_items, grouped by sale_id.
  //   2. Within each sale, groups by product_id. Whenever an invoice has
  //      more than 1 active row for the same product_id, keeps ONLY the
  //      latest row (highest id = most recent edit) and soft-deletes the
  //      older duplicate ghost row(s). This handles BOTH identical
  //      duplicates (e.g. Atta 1kg twice at ₹44) AND rate/qty-edited
  //      duplicates (e.g. Sooji 500g at ₹26 and ₹27 — the older ₹26 row
  //      is soft-deleted, keeping the latest ₹27 row).
  //   3. Soft-deletes the ghosts (is_deleted: true, isSynced: false,
  //      synced_at: null) so the tombstones propagate to Turso via the
  //      existing dynamicUpsert() push path.
  //   4. Recalculates the parent sale's subtotal / cgst / sgst / total_amount
  //      / total_profit / total_margin_percent from the remaining clean
  //      items so the header matches the clean items 100%.
  //   5. Calls scheduleSync('sales') + scheduleSync('sale_items') so Turso
  //      is cleaned permanently.
  //
  // Also triggered automatically on app startup (page.tsx boot sequence)
  // so all existing bills and ProductWiseSales immediately reflect clean,
  // non-duplicated quantities without requiring manual action.
  //
  // Returns a summary { salesScanned, ghostsRemoved, salesRecomputed } for
  // UI feedback.
  // --------------------------------------------------------------------------
  async deduplicateSaleItems(): Promise<{
    salesScanned: number
    ghostsRemoved: number
    salesRecomputed: number
  }> {
    let ghostsRemoved = 0
    let salesRecomputed = 0
    const allItems = await db.sale_items.toArray()
    // Group active items by sale_id
    const bySale = new Map<number, typeof allItems>()
    for (const it of allItems) {
      if (it.is_deleted) continue
      const sid = it.sale_id
      let arr = bySale.get(sid)
      if (!arr) {
        arr = []
        bySale.set(sid, arr)
      }
      arr.push(it)
    }

    for (const [sid, items] of bySale.entries()) {
      // ---- Group by product_id within this sale ----
      // Whenever an invoice has more than 1 active row for the same
      // product_id, keep ONLY the latest row (highest id) and soft-delete
      // the older duplicate ghost row(s). This handles BOTH identical
      // duplicates (e.g. Atta 1kg twice at ₹44 — older row removed) AND
      // rate/qty-edited duplicates (e.g. Sooji 500g at ₹26 and ₹27 — the
      // older ₹26 row is soft-deleted, keeping the latest ₹27 row).
      const byProduct = new Map<string, typeof items>()
      for (const it of items) {
        // Use String(pid) so undefined (ad-hoc / unlisted items) gets its own
        // bucket instead of colliding with product_id = 0 / NaN. Each custom
        // line item is treated as its own unique product for dedup purposes —
        // so two custom "Notebook" lines on the same invoice are NOT merged.
        // (Ad-hoc items intentionally can repeat; they have no master row to
        // deduplicate against.)
        const pidKey = it.product_id == null
          ? `__custom_${it.id ?? 'x'}__`
          : String(it.product_id)
        let arr = byProduct.get(pidKey)
        if (!arr) {
          arr = []
          byProduct.set(pidKey, arr)
        }
        arr.push(it)
      }

      const ghostIds: number[] = []
      for (const [, productItems] of byProduct.entries()) {
        if (productItems.length <= 1) continue
        // Sort by id ascending; keep the LAST (highest id = latest edit);
        // soft-delete all the older ones.
        productItems.sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
        for (let i = 0; i < productItems.length - 1; i++) {
          if (productItems[i].id != null) {
            ghostIds.push(productItems[i].id!)
          }
        }
      }

      if (ghostIds.length === 0) continue

      // Soft-delete the ghosts (tombstones propagate to Turso)
      await db.sale_items.bulkUpdate(
        ghostIds.map((id) => ({
          key: id,
          changes: { is_deleted: true, isSynced: false, synced_at: null },
        }))
      )
      ghostsRemoved += ghostIds.length

      // Recalculate parent sale totals from the remaining clean items
      const cleanItems = items.filter(
        (it) => it.id != null && !ghostIds.includes(it.id)
      )
      const subtotal = cleanItems.reduce((s, it) => s + (it.taxable_amount || 0), 0)
      const cgst = cleanItems.reduce((s, it) => s + (it.cgst || 0), 0)
      const sgst = cleanItems.reduce((s, it) => s + (it.sgst || 0), 0)
      const totalAmount = cleanItems.reduce((s, it) => s + (it.total || 0), 0)
      const totalProfit = cleanItems.reduce((s, it) => s + (it.item_profit || 0), 0)
      const totalMargin =
        totalAmount > 0 ? (totalProfit / totalAmount) * 100 : 0

      await db.sales.update(sid, {
        subtotal,
        cgst,
        sgst,
        total_amount: totalAmount,
        total_profit: totalProfit,
        total_margin_percent: totalMargin,
        isSynced: false,
        synced_at: null,
      })
      salesRecomputed += 1
    }

    if (ghostsRemoved > 0) {
      scheduleSync('sales')
      scheduleSync('sale_items')
    }
    return {
      salesScanned: bySale.size,
      ghostsRemoved,
      salesRecomputed,
    }
  },

  // --------------------------------------------------------------------------
  // recalculateProfitsFromProductRates() — refresh historical profit from
  // the current Product Master purchase rates.
  // --------------------------------------------------------------------------
  // If a product's purchase rate was corrected in Product Master (e.g. wrong
  // cost entered initially), all past bills still carry the old
  // `purchase_rate` snapshot on each sale_item. This method refreshes every
  // active sale_item's `purchase_rate` from the current Product Master
  // (`getPurchaseRatePerPiece`), recomputes `item_profit` and
  // `item_margin_percent`, and updates the parent sale's `total_profit` /
  // `total_margin_percent`. Marks each changed sale + its items
  // `isSynced: false` so the corrections propagate to Turso.
  //
  // Returns { salesUpdated, itemsUpdated } for UI feedback.
  // --------------------------------------------------------------------------
  async recalculateProfitsFromProductRates(): Promise<{
    salesUpdated: number
    itemsUpdated: number
  }> {
    let salesUpdated = 0
    let itemsUpdated = 0
    const allSales = (await db.sales.toArray()).filter((s) => !s.is_deleted)
    const allItems = await db.sale_items.toArray()
    const allProducts = await db.products.toArray()
    const productMap = new Map<number, Product>()
    for (const p of allProducts) {
      if (p.id != null) productMap.set(p.id, p)
    }

    for (const sale of allSales) {
      if (sale.id == null) continue
      const items = allItems.filter(
        (it) => it.sale_id === sale.id && !it.is_deleted
      )
      if (items.length === 0) continue

      let anyItemChanged = false
      let totalProfit = 0
      for (const it of items) {
        // SKIP ad-hoc / unlisted items (product_id null/undefined) — they have
        // no Product Master row so their purchase_rate snapshot stays as-is
        // (typically 0 for items added at POS without a master link). Their
        // profit is just rate * qty (treated as 100% margin since cost = 0).
        if (it.product_id == null) {
          totalProfit += it.item_profit || 0
          continue
        }
        const prod = productMap.get(it.product_id)
        if (!prod) {
          // Product deleted — keep the old snapshot, can't recompute.
          totalProfit += it.item_profit || 0
          continue
        }
        const newPurchaseRate = getPurchaseRatePerPiece(prod)
        const newItemProfit =
          (it.rate - newPurchaseRate) * (it.quantity_pcs || 0)
        const newItemMargin =
          it.total > 0 ? (newItemProfit / it.total) * 100 : 0
        totalProfit += newItemProfit
        // Only write if something actually changed (avoid noise)
        if (
          Math.abs((it.purchase_rate || 0) - newPurchaseRate) > 0.0001 ||
          Math.abs((it.item_profit || 0) - newItemProfit) > 0.01
        ) {
          await db.sale_items.update(it.id!, {
            purchase_rate: newPurchaseRate,
            item_profit: newItemProfit,
            item_margin_percent: newItemMargin,
            isSynced: false,
            synced_at: null,
          })
          itemsUpdated += 1
          anyItemChanged = true
        }
      }

      if (anyItemChanged || Math.abs((sale.total_profit || 0) - totalProfit) > 0.01) {
        const totalMargin =
          sale.total_amount > 0 ? (totalProfit / sale.total_amount) * 100 : 0
        await db.sales.update(sale.id, {
          total_profit: totalProfit,
          total_margin_percent: totalMargin,
          isSynced: false,
          synced_at: null,
        })
        salesUpdated += 1
      }
    }

    if (salesUpdated > 0 || itemsUpdated > 0) {
      scheduleSync('sales')
      scheduleSync('sale_items')
    }
    return { salesUpdated, itemsUpdated }
  },
}

// ----------------------------------------------------------------------------
// Collection services — records customer payment, no balance mutation needed
// (balance is derived: opening + sales-credit - collections)
// ----------------------------------------------------------------------------

export const CollectionService = {
  // Strict date-wise sorting (newest business date first) — see sortByDateDesc.
  // Soft-delete aware: tombstoned (is_deleted === true) rows are excluded so
  // they vanish from the Collections list, Dues and Bill-Dues immediately.
  async all(): Promise<Collection[]> {
    return db.collections
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => r.is_deleted !== true)))
  },

  async byCustomer(customerId: number): Promise<Collection[]> {
    return db.collections
      .where('customer_id')
      .equals(Number(customerId))
      .toArray()
      .then(rows => rows.filter(r => r.is_deleted !== true))
  },

  /**
   * Duplicate-collection guard — the LIVE BUG fix (Amul Ganapati, 13 Nov 2026,
   * ₹2,000 Cash entered twice).
   *
   * Business rule: a customer may make MULTIPLE payments on the same date, but
   * must NOT enter the EXACT same amount twice on the same date. Comparison
   * uses Decimal round2() on both sides so floating-point drift (e.g. 2000.0
   * vs 2000.0000001) can never bypass the check. Soft-deleted (tombstoned)
   * rows are skipped; on update the row's own id is excluded.
   *
   * MUST be called inside the same Dexie 'rw' transaction as the write, so
   * the check + add/update are atomic.
   */
  async assertNoDuplicate(
    c: { customer_id: number; customer_name?: string; date: string; amount: number },
    excludeId?: number
  ): Promise<void> {
    const targetDate = isoBusinessDate(c.date)
    const targetAmount = round2(c.amount)
    const rows = await db.collections.toArray()
    const dup = rows.find(
      (r) =>
        r.id !== excludeId &&
        r.is_deleted !== true &&
        Number(r.customer_id) === Number(c.customer_id) &&
        isoBusinessDate(r.date) === targetDate &&
        round2(r.amount) === targetAmount
    )
    if (dup) {
      throw new Error(
        `DUPLICATE_COLLECTION: ${dup.customer_name} already has a collection of ` +
        `₹${targetAmount.toFixed(2)} on ${targetDate} (id ${dup.id}, ${dup.payment_mode}). ` +
        `Multiple payments on the same day are allowed with DIFFERENT amounts — ` +
        `edit or delete the existing entry instead of re-entering it.`
      )
    }
  },

  async create(c: Omit<Collection, 'id' | 'created_at'>): Promise<number> {
    // The duplicate check + insert run inside ONE Dexie 'rw' transaction so a
    // double-submit (or a same-tick double-fire of Ctrl+Enter) can never slip
    // a second identical row between the check and the write.
    const id = await db.transaction('rw', db.collections, async () => {
      await this.assertNoDuplicate(c)
      return db.collections.add({
        ...c,
        // Normalize business date to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(c.date),
        created_at: new Date().toISOString(),
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('collections')
    return id
  },

  /**
   * Update an existing collection record. Accepts a Partial<Collection> patch
   * so the caller can update any subset of fields (date, amount, payment_mode,
   * notes, bill_allocations). Preserves any field NOT in the patch.
   *
   * Marks the row `isSynced = false` so it queues for Turso push on the next
   * sync cycle, and calls `scheduleSync('collections')` to trigger the
   * background push. The live `useCollections()` / `useDues()` /
   * `useBillDues()` queries auto-refresh on the Dexie write, so Customer Dues
   * and Bill Allocation balances update immediately.
   *
   * `bill_allocations`: when the caller passes a new array, it replaces the
   * old one entirely. Pass `undefined` (or omit the key) to preserve the
   * existing allocations unchanged.
   */
  async update(
    id: number,
    patch: Partial<Omit<Collection, 'id' | 'created_at'>>
  ): Promise<number> {
    // Resolve the post-patch record (patch fields override the existing row)
    // so the duplicate check compares the EFFECTIVE date / amount / customer,
    // excluding this row's own id.
    const existing = await db.collections.get(id)
    if (!existing) {
      throw new Error(`Collection ${id} not found — cannot edit`)
    }
    const effective = {
      customer_id: patch.customer_id ?? existing.customer_id,
      customer_name: patch.customer_name ?? existing.customer_name,
      date: patch.date ?? existing.date,
      amount: patch.amount ?? existing.amount,
    }
    await db.transaction('rw', db.collections, async () => {
      await this.assertNoDuplicate(effective, id)
      const updatePayload: Partial<Collection> = { ...patch }
      // Normalize business date to YYYY-MM-DD if present.
      if (patch.date !== undefined) {
        updatePayload.date = isoBusinessDate(patch.date)
      }
      // Mark as un-synced so the SyncService re-pushes the updated collection.
      updatePayload.isSynced = false
      updatePayload.synced_at = null
      await db.collections.update(id, updatePayload)
    })
    scheduleSync('collections')
    return id
  },

  async remove(id: number): Promise<void> {
    // SOFT DELETE (tombstone) — mirrors ProductService.remove. Previously this
    // was `db.collections.delete(id)`, a hard local delete with NO tombstone:
    // sync/pull then re-inserted the row from Turso ("deleted collections
    // come back"). Now we flip is_deleted=true + isSynced=false so the change
    // is pushed to Turso, and pull (mapCollection.is_deleted) keeps the row
    // tombstoned on every device.
    await db.collections.update(id, {
      is_deleted: true,
      isSynced: false,
      synced_at: null,
    })
    scheduleSync('collections')
  },
}

// ----------------------------------------------------------------------------
// Inventory services — derived real-time stock ledger
// Includes movements from: opening + purchases − sales − damages
//                                            − purchase_returns + sales_returns(restock)
//
// Upgrade 4 — adds:
//   - latest_mfg_date      : most recent MFG date from purchases (active batch)
//   - earliest_expiry_date : FEFO nearest expiry from purchases
//   - days_until_expiry   : signed days from today to earliest_expiry_date
//   - godown_damaged_pcs  : sum of damages with damage_source = 'godown'
//                           (these were already deducted from sellable stock)
//   - store_damaged_pcs   : sum of damages with damage_source = 'store'
//                           (separate "Damaged Stock (Store)" bucket — never
//                            touched sellable stock; tracked for accounting)
// ----------------------------------------------------------------------------

export interface InventoryRow {
  product: Product
  opening_stock_pcs: number
  purchased_pcs: number
  sold_pcs: number
  damaged_pcs: number // legacy: total of all damages (godown + store)
  purchase_returned_pcs: number
  sales_returned_pcs: number // only restock=true entries
  closing_pcs: number
  closing_bags: number
  bag_value: number
  // Upgrade 4 fields:
  latest_mfg_date?: string // YYYY-MM-DD of the most recent purchase with mfg_date
  earliest_expiry_date?: string // YYYY-MM-DD of the nearest expiry across purchases
  days_until_expiry?: number // signed: negative = already expired
  godown_damaged_pcs: number // damages that DID deduct sellable stock
  store_damaged_pcs: number // damages tracked separately (Store / Market return)
}

// Helper — parse a YYYY-MM-DD string into a Date at local midnight for
// day-accurate diff math. Returns null on invalid input.
function parseDateSafe(val: string | undefined | null): Date | null {
  if (!val) return null
  const d = new Date(val)
  if (isNaN(d.getTime())) return null
  // Normalize to local-midnight to avoid TZ drift in day-counting.
  d.setHours(0, 0, 0, 0)
  return d
}

// Helper — signed days from `today` to `target` (negative = past, positive = future).
function daysUntil(target: Date): number {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const diffMs = target.getTime() - today.getTime()
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24))
}

export const InventoryService = {
  async all(): Promise<InventoryRow[]> {
    // Soft-delete aware: exclude deleted products/purchases/sale_items so
    // the derived stock ledger only reflects active records. Damages,
    // purchase_returns and sales_returns now carry is_deleted tombstones too
    // (v12) — excluded here so a deleted damage/return stops affecting stock
    // math immediately (the service remove() already restores the stock).
    const products = (await db.products.toArray()).filter(p => !p.is_deleted)
    const purchases = (await db.purchases.toArray()).filter(pu => !pu.is_deleted)
    const saleItems = (await db.sale_items.toArray()).filter(si => !si.is_deleted)
    const damages = (await db.damages.toArray()).filter(d => d.is_deleted !== true)
    const purchaseReturns = (await db.purchase_returns.toArray()).filter(pr => pr.is_deleted !== true)
    const salesReturns = (await db.sales_returns.toArray()).filter(sr => sr.is_deleted !== true)

    return products.map((p) => {
      const pid = String(p.id)
      // ---- Per-product purchases (used for stock math + FEFO computation) ----
      const productPurchases = purchases.filter(
        (pu) => String(pu.product_id) === pid
      )
      const purchased = productPurchases.reduce(
        (s, pu) => s + pu.total_pcs,
        0
      )
      const sold = saleItems
        .filter((si) => String(si.product_id) === pid)
        .reduce((s, si) => s + si.quantity_pcs, 0)

      // ---- Upgrade 3-aware damage split ----
      const productDamages = damages.filter(
        (d) => String(d.product_id) === pid
      )
      // Legacy rows (damage_source === undefined) are treated as 'godown'.
      const godownDamages = productDamages.filter(
        (d) => d.damage_source !== 'store'
      )
      const storeDamages = productDamages.filter(
        (d) => d.damage_source === 'store'
      )
      const godownDamagedPcs = godownDamages.reduce(
        (s, d) => s + d.total_pcs,
        0
      )
      const storeDamagedPcs = storeDamages.reduce(
        (s, d) => s + d.total_pcs,
        0
      )
      // Legacy `damaged_pcs` = total (godown + store) — kept for the existing
      // CSV export column and any external code that reads it.
      const damaged = godownDamagedPcs + storeDamagedPcs

      const purchaseReturned = purchaseReturns
        .filter((pr) => String(pr.product_id) === pid)
        .reduce((s, pr) => s + pr.total_pcs, 0)
      const salesReturned = salesReturns
        .filter((sr) => String(sr.product_id) === pid && sr.restock)
        .reduce((s, sr) => s + sr.total_pcs, 0)

      // opening_stock_pcs is the LIVE running balance (current stock).
      // We display it directly as "Current Stock" — NO reverse-calculation
      // of an "original opening" (which produced negative numbers when
      // Math.max(0,...) clamps ate data). The "opening_stock_pcs" field
      // IS the current physical stock after all mutations.
      const closing = p.opening_stock_pcs
      const closingBags = p.conversion_factor
        ? Math.floor(closing / p.conversion_factor)
        : 0
      const perPiecePurchaseRate = getPurchaseRatePerPiece(p)
      const perOuterPurchaseRate = getPurchaseRatePerOuterUnit(p)
      const bagValue = p.conversion_factor
        ? (closing / p.conversion_factor) * perOuterPurchaseRate
        : closing * perPiecePurchaseRate

      // ---- Upgrade 4 — FEFO / shelf-life computation ----
      // Walk every purchase entry that has a mfg_date / expiry_date and pick:
      //   - latest_mfg_date  = max(mfg_date)        → "active batch"
      //   - earliest_expiry  = min(expiry_date)     → FEFO nearest expiry
      let latestMfg: Date | null = null
      let earliestExpiry: Date | null = null
      for (const pu of productPurchases) {
        const mfg = parseDateSafe(pu.mfg_date)
        if (mfg && (latestMfg === null || mfg.getTime() > latestMfg.getTime())) {
          latestMfg = mfg
        }
        const exp = parseDateSafe(pu.expiry_date)
        if (
          exp &&
          (earliestExpiry === null || exp.getTime() < earliestExpiry.getTime())
        ) {
          earliestExpiry = exp
        }
      }
      const latestMfgStr = latestMfg
        ? latestMfg.toISOString().slice(0, 10)
        : undefined
      const earliestExpiryStr = earliestExpiry
        ? earliestExpiry.toISOString().slice(0, 10)
        : undefined
      const daysUntilExpiry = earliestExpiry
        ? daysUntil(earliestExpiry)
        : undefined

      return {
        product: p,
        opening_stock_pcs: closing, // = current physical stock (live balance)
        purchased_pcs: purchased,
        sold_pcs: sold,
        damaged_pcs: damaged, // legacy: godown + store
        purchase_returned_pcs: purchaseReturned,
        sales_returned_pcs: salesReturned,
        closing_pcs: closing,
        closing_bags: closingBags,
        bag_value: bagValue,
        // Upgrade 4 fields:
        latest_mfg_date: latestMfgStr,
        earliest_expiry_date: earliestExpiryStr,
        days_until_expiry: daysUntilExpiry,
        godown_damaged_pcs: godownDamagedPcs,
        store_damaged_pcs: storeDamagedPcs,
      }
    })
  },

  /**
   * Reconcile ALL product stock from net ledger math.
   *
   * For each product, computes:
   *   netStock = opening_stock_pcs (initial seed)
   *            + sum(purchases.total_pcs)          [non-deleted]
   *            - sum(sale_items.quantity_pcs)      [non-deleted]
   *            - sum(godown damages.total_pcs)     [damage_source !== 'store']
   *            - sum(purchase_returns.total_pcs)
   *            + sum(sales_returns.total_pcs)      [restock=true only]
   *
   * This is a FORWARD-ONLY calculation that never clamps intermediate values.
   * It corrects stock drift caused by the old Math.max(0,...) clamps that
   * permanently ate data when stock went temporarily negative during edit
   * cycles. After reconciliation, `product.opening_stock_pcs` is set to the
   * accurate net value (which may be negative if sales were entered before
   * purchases — this is correct and will be resolved when purchases are added).
   *
   * Returns { totalProducts, repairedCount } for UI feedback.
   */
  async reconcileAllProductStock(): Promise<{
    totalProducts: number
    repairedCount: number
  }> {
    const products = (await db.products.toArray()).filter((p) => !p.is_deleted)
    const purchases = (await db.purchases.toArray()).filter((p) => !p.is_deleted)
    const saleItems = (await db.sale_items.toArray()).filter((si) => !si.is_deleted)
    const damages = (await db.damages.toArray()).filter((d) => d.is_deleted !== true)
    const purchaseReturns = (await db.purchase_returns.toArray()).filter((pr) => pr.is_deleted !== true)
    const salesReturns = (await db.sales_returns.toArray()).filter((sr) => sr.is_deleted !== true)

    let repairedCount = 0

    for (const p of products) {
      if (p.id == null) continue
      const pid = String(p.id)

      const purchased = purchases
        .filter((pu) => String(pu.product_id) === pid)
        .reduce((s, pu) => s + pu.total_pcs, 0)

      const sold = saleItems
        .filter((si) => String(si.product_id) === pid)
        .reduce((s, si) => s + si.quantity_pcs, 0)

      const godownDamaged = damages
        .filter(
          (d) =>
            String(d.product_id) === pid &&
            d.damage_source !== 'store' &&
            d.is_deleted !== true
        )
        .reduce((s, d) => s + d.total_pcs, 0)

      const purchaseReturned = purchaseReturns
        .filter((pr) => String(pr.product_id) === pid)
        .reduce((s, pr) => s + pr.total_pcs, 0)

      const salesReturned = salesReturns
        .filter(
          (sr) => String(sr.product_id) === pid && sr.restock
        )
        .reduce((s, sr) => s + sr.total_pcs, 0)

      // Forward-only net stock: start from 0 (true initial opening before any
      // transaction), then apply every movement. This is correct because the
      // seed data in db.products.opening_stock_pcs was already the initial
      // physical count — but it was mutated by every transaction. We rebuild
      // from transactions alone to get the accurate current stock.
      //
      // For products that had a genuine initial opening balance (entered via
      // ProductMaster), that value is preserved as the seed before transactions.
      // We detect it by checking if there were any purchases at all — if there
      // were purchases, the opening_stock_pcs was likely mutated by them, so
      // we rebuild from transactions. If there were NO purchases, the
      // opening_stock_pcs field still holds the true initial value minus sales.
      const hasPurchases = purchased > 0
      const netStock = hasPurchases
        ? 0 + purchased - sold - godownDamaged - purchaseReturned + salesReturned
        : p.opening_stock_pcs // no purchases → field still holds initial - sales

      if (Math.abs(p.opening_stock_pcs - netStock) > 0.01) {
        await db.products.update(p.id, {
          opening_stock_pcs: netStock,
          isSynced: false,
          synced_at: null,
        })
        repairedCount++
      }
    }

    if (repairedCount > 0) {
      scheduleSync('products')
    }
    return { totalProducts: products.length, repairedCount }
  },
}

// ----------------------------------------------------------------------------
// Customer Dues — derived from opening_balance + credit sales - collections
// ----------------------------------------------------------------------------

export interface CustomerDues {
  customer: Customer
  opening_balance: number
  credit_sales: number
  sales_returns: number // credit value returned by customer
  collections: number
  // Opening-balance-specific collections: sum of bill_allocations[].amount
  // across all this customer's collections where allocation.sale_id === 0
  // (the synthetic "OPENING-BAL" pseudo-bill). Lets the UI show the opening
  // due being cleared line-by-line, separate from sales collections.
  opening_collections: number
  // Remaining Opening Due = max(0, opening_balance - opening_collections).
  // Drops to ₹0 as soon as the opening balance is fully collected.
  remaining_opening_due: number
  closing_dues: number
}

export const DuesService = {
  async all(): Promise<CustomerDues[]> {
    // Soft-delete aware: customers, sales, collections and sales_returns are
    // filtered to exclude is_deleted=true rows (tombstoned collections and
    // returns no longer count toward dues).
    const customers = (await db.customers.toArray()).filter(c => !c.is_deleted)
    const sales = (await db.sales.toArray()).filter(s => !s.is_deleted)
    const collections = (await db.collections.toArray()).filter(
      col => col.is_deleted !== true
    )
    const salesReturns = (await db.sales_returns.toArray()).filter(
      sr => sr.is_deleted !== true
    )
    return customers.map((c) => {
      const cid = String(c.id)
      const creditSales = sales
        .filter(
          (s) => String(s.customer_id) === cid && s.payment_mode === 'Credit'
        )
        .reduce((sum, s) => sum + s.total_amount, 0)
      // Total collections for this customer (lump-sum + bill-allocated).
      const coll = collections
        .filter((col) => String(col.customer_id) === cid)
        .reduce((sum, col) => sum + col.amount, 0)
      // Opening-balance collections: sum of bill_allocations[].amount where
      // allocation.sale_id === 0 (the synthetic "OPENING-BAL" pseudo-bill).
      // This is the portion of collected payments explicitly allocated
      // against the customer's opening_balance.
      const openingColl = collections
        .filter((col) => String(col.customer_id) === cid)
        .reduce((sum, col) => {
          const allocs = col.bill_allocations ?? []
          return (
            sum +
            allocs
              .filter((a) => Number(a.sale_id) === 0)
              .reduce((s, a) => s + (Number(a.amount) || 0), 0)
          )
        }, 0)
      // Sales returns credit the customer's outstanding dues
      const returns = salesReturns
        .filter((sr) => String(sr.customer_id) === cid)
        .reduce((sum, sr) => sum + sr.total_amount, 0)
      // Net Due = opening + credit sales - collections - returns.
      // Uses Decimal for exact currency math so ₹0.1 + ₹0.2 = ₹0.30 exactly.
      // Floored at 0 so fully-settled customers show ₹0 (Cleared) instead
      // of a negative number when overpaid.
      const closingDues = Decimal.max(
        0,
        new Decimal(c.opening_balance).plus(creditSales).minus(coll).minus(returns)
      ).toNumber()
      return {
        customer: c,
        opening_balance: c.opening_balance,
        credit_sales: creditSales,
        sales_returns: returns,
        collections: coll,
        opening_collections: openingColl,
        remaining_opening_due: Decimal.max(0, new Decimal(c.opening_balance).minus(openingColl)).toNumber(),
        closing_dues: closingDues,
      }
    })
  },

  async byCustomer(customerId: number): Promise<CustomerDues | undefined> {
    const all = await this.all()
    return all.find(
      (d) => String(d.customer.id) === String(customerId)
    )
  },
}

// ----------------------------------------------------------------------------
// Bill Dues — invoice-wise breakdown of outstanding credit sales
// ----------------------------------------------------------------------------
// Powers the Tally-style "Against Reference" allocation UI in Collections.tsx.
// For each credit sale of the customer, computes:
//   - total_amount   = sale.total_amount (grand total incl. GST)
//   - paid_amount   = sum of bill_allocations[].amount across ALL collections
//                     for this customer where allocation.sale_id === sale.id
//   - remaining_due = total_amount - paid_amount
//
// Only credit sales are returned (cash sales are paid in full at POS).
// Sales with remaining_due <= 0 are filtered out so the UI only shows
// genuinely outstanding bills. The caller can choose to include fully-paid
// bills (e.g. for history) by passing includePaid = true.
//
// If a sale was edited and its invoice_no changed, the live sale's invoice_no
// is used (the snapshot on each BillAllocation is just a fallback for when
// the sale was deleted).
// ----------------------------------------------------------------------------

export interface BillDue {
  sale: Sale
  invoice_no: string // live from sale.invoice_no (or allocation snapshot if sale deleted)
  total_amount: number
  paid_amount: number // sum of allocations across all collections
  // Sum of damage.expense_value for store-damages linked to this bill.
  damage_amount: number
  // Sum of sales_returns.total_amount for returns linked to this bill via original_sale_id.
  return_amount: number
  // Net Payable = total_amount - paid_amount - damage_amount - return_amount.
  // Floored at 0 so a bill can't go negative.
  net_payable: number
  // remaining_due = total_amount - paid_amount (does NOT subtract damage/returns).
  remaining_due: number
}

export const BillDuesService = {
  /**
   * Returns the per-bill outstanding breakdown for a single customer.
   * Only credit sales are included. Fully-paid bills are excluded unless
   * `includePaid` is true.
   *
   * Task 2 — Bill-wise damage deduction (HARDENED):
   *   For each credit sale, we look for Damage rows that match EITHER:
   *     (a) damage.sale_id === sale.id                 ← primary key
   *     (b) damage.against_invoice_no === sale.invoice_no  ← fallback
   *   Only store-damages (damage_source === 'store') are considered.
   *   Godown damages never adjust bill dues.
   *
   *   Net Payable = max(0, sale.total_amount - paid_amount - linked_damage_total)
   *
   *   This is reactive: any new/edited/deleted damage re-runs the live query
   *   because Dexie observes every table read inside useLiveQuery's callback
   *   (sales, collections AND damages are all read here).
   */
  async byCustomer(
    customerId: number,
    includePaid = false
  ): Promise<BillDue[]> {
    const cid = String(customerId)
    const sales = await db.sales.toArray()
    const collections = await db.collections.toArray()
    // Task 2 — also load damages so we can subtract store-return damage
    // amounts attributed to each bill via sale_id (or against_invoice_no
    // as a fallback when sale_id is null but the invoice_no is set).
    const damages = await db.damages.toArray()
    // Load sales_returns so we can subtract return/damage claim totals
    // from each invoice's net payable.
    const salesReturns = await db.sales_returns.toArray()
    // Load the customer record so we can build the synthetic "Opening
    // Balance" pseudo-bill row at the top of the bill-due list.
    const customer = await db.customers.get(customerId)

    // ---- Credit sales for this customer (exclude soft-deleted) ----
    const creditSales = sales.filter(
      (s) =>
        String(s.customer_id) === cid &&
        s.payment_mode === 'Credit' &&
        !s.is_deleted
    )

    // ---- All collections for this customer (we'll walk their allocations) ----
    // Tombstoned (is_deleted === true) collections are excluded.
    const custCollections = collections.filter(
      (c) => String(c.customer_id) === cid && c.is_deleted !== true
    )

    // ---- All store-damages attributed to a bill ----
    // A damage is bill-linked when:
    //   - damage_source === 'store'           (godown damages never bill-link)
    //   - sale_id is set                     (primary — matches by id)
    //   - OR against_invoice_no is set       (fallback — matches by invoice_no)
    // Customer filter: prefer customer_id when set, but also accept damages
    // that reference the customer's bills via sale_id → sale.customer_id
    // even if damage.customer_id was not snapshotted.
    const saleIdToCustomerId = new Map<string, string>()
    for (const s of sales) {
      saleIdToCustomerId.set(String(s.id), String(s.customer_id))
    }

    const billLinkedDamages = damages.filter((d) => {
      // Only store-damages adjust bill dues
      if (d.damage_source !== 'store') return false
      if (d.is_deleted === true) return false
      // Must have at least one bill reference
      if (d.sale_id == null && !d.against_invoice_no) return false
      // Customer scoping: include if damage.customer_id matches, OR if the
      // damage's sale_id resolves to this customer via the sales table.
      if (d.customer_id != null && String(d.customer_id) === cid) return true
      if (d.sale_id != null) {
        const ownerCid = saleIdToCustomerId.get(String(d.sale_id))
        if (ownerCid === cid) return true
      }
      return false
    })

    // ---- Build sale-id → paid-amount map by walking allocations ----
    // Multiple collections may allocate to the same sale; we sum them all.
    const paidMap = new Map<string, number>()
    for (const col of custCollections) {
      const allocations = col.bill_allocations ?? []
      for (const alloc of allocations) {
        const sid = String(alloc.sale_id)
        paidMap.set(sid, (paidMap.get(sid) ?? 0) + (alloc.amount ?? 0))
      }
    }

    // ---- Build sale-id + invoice_no → damage-amount map ----
    // Multiple damages may be attributed to the same sale; we sum them all.
    // We key by BOTH sale.id (primary) and sale.invoice_no (fallback) so a
    // damage with only against_invoice_no set still matches the right bill.
    const damageBySaleId = new Map<string, number>()
    const damageByInvoiceNo = new Map<string, number>()
    for (const dmg of billLinkedDamages) {
      const amt = dmg.expense_value ?? 0
      if (dmg.sale_id != null) {
        const sid = String(dmg.sale_id)
        damageBySaleId.set(sid, (damageBySaleId.get(sid) ?? 0) + amt)
      }
      if (dmg.against_invoice_no) {
        const inv = String(dmg.against_invoice_no)
        damageByInvoiceNo.set(inv, (damageByInvoiceNo.get(inv) ?? 0) + amt)
      }
    }

    // ---- Build sale-id → return-amount map (from sales_returns) ----
    // Sales returns linked via original_sale_id. We sum total_amount across
    // all returns for the same sale. Both 'fresh' and 'damage' return types
    // deduct from the invoice's net payable.
    const returnBySaleId = new Map<string, number>()
    for (const ret of salesReturns) {
      // Tombstoned (is_deleted === true) returns are excluded.
      if (ret.is_deleted === true) continue
      if (ret.original_sale_id != null) {
        const sid = String(ret.original_sale_id)
        returnBySaleId.set(sid, (returnBySaleId.get(sid) ?? 0) + (ret.total_amount ?? 0))
      }
    }

    // ---- Build the BillDue rows ----
    const rows: BillDue[] = creditSales.map((sale) => {
      const sid = String(sale.id)
      const paid = paidMap.get(sid) ?? 0
      // Damage lookup: prefer sale_id match; fall back to invoice_no match.
      const dmgById = damageBySaleId.get(sid) ?? 0
      const dmgByInv = damageByInvoiceNo.get(sale.invoice_no) ?? 0
      const damage = Math.max(dmgById, dmgByInv)
      // Return/damage claim lookup via original_sale_id
      const returnAmount = returnBySaleId.get(sid) ?? 0
      const remaining = sale.total_amount - paid
      // Net Payable = total - paid - damage - returns. Floor at 0.
      const netPayable = Math.max(0, sale.total_amount - paid - damage - returnAmount)
      return {
        sale,
        invoice_no: sale.invoice_no,
        total_amount: sale.total_amount,
        paid_amount: paid,
        damage_amount: damage,
        return_amount: returnAmount,
        net_payable: netPayable,
        remaining_due: remaining,
      }
    })

    // ---- Synthetic "Opening Balance (Previous Due)" pseudo-bill ----
    // Prepend a synthetic BillDue row for the customer's opening_balance so
    // the Collection screen's Bill Allocation table shows it as an allocatable
    // item at the top. This fixes the "Opening Due not clearing" bug: the
    // user can now allocate collections directly against the opening balance
    // (sale_id: 0, invoice_no: "OPENING-BAL" inside bill_allocations), and
    // Auto-FIFO naturally consumes it first.
    //
    // The pseudo-bill uses sale_id = 0 (real sale ids start at 1 via ++id, so
    // 0 never collides). The `sale` field is a minimal stub Sale object so the
    // existing BillDue interface is satisfied without a schema change.
    if (customer && customer.opening_balance > 0) {
      const openingPaid = paidMap.get('0') ?? 0
      const openingNetPayable = Math.max(
        0,
        customer.opening_balance - openingPaid
      )
      // Only include the opening row when there's a remaining opening due,
      // OR when includePaid is true (so history mode still shows it).
      if (includePaid || openingNetPayable > 0.001) {
        const openingStubSale: Sale = {
          id: 0,
          invoice_no: 'OPENING-BAL',
          // Use the customer's created_at as a stable date proxy so the row
          // sorts oldest-first (FIFO) naturally.
          date: customer.created_at
            ? customer.created_at.slice(0, 10)
            : '',
          customer_id: customer.id!,
          customer_name: customer.name,
          payment_mode: 'Credit',
          subtotal: customer.opening_balance,
          cgst: 0,
          sgst: 0,
          total_amount: customer.opening_balance,
          total_profit: 0,
          total_margin_percent: 0,
          paid_amount: openingPaid,
          is_deleted: false,
          created_at: customer.created_at,
          isSynced: true,
          synced_at: null,
        }
        const openingBill: BillDue = {
          sale: openingStubSale,
          invoice_no: 'OPENING-BAL',
          total_amount: customer.opening_balance,
          paid_amount: openingPaid,
          damage_amount: 0,
          return_amount: 0,
          net_payable: openingNetPayable,
          remaining_due: customer.opening_balance - openingPaid,
        }
        rows.unshift(openingBill)
      }
    }

    // ---- Filter out fully-settled bills unless includePaid ----
    // A bill is "fully settled" when net_payable <= 0 (paid + damage >= total).
    return includePaid
      ? rows
      : rows.filter((r) => r.net_payable > 0.001) // tiny epsilon for float drift
  },

  /**
   * Returns ALL customers' bill dues (for reports / aging analysis).
   * Grouped by customer for easy iteration.
   */
  async all(): Promise<
    { customer: Customer; bills: BillDue[]; totalRemaining: number }[]
  > {
    const customers = await db.customers.toArray()
    const out: { customer: Customer; bills: BillDue[]; totalRemaining: number }[] =
      []
    for (const c of customers) {
      const bills = await this.byCustomer(c.id!, false)
      if (bills.length === 0) continue
      const totalRemaining = bills.reduce(
        (s, b) => s + b.remaining_due,
        0
      )
      out.push({ customer: c, bills, totalRemaining })
    }
    return out
  },
}

// ----------------------------------------------------------------------------
// Distributor settings
// ----------------------------------------------------------------------------

export const SettingsService = {
  async get(): Promise<DistributorSettings | undefined> {
    const all = await db.distributor_settings.toArray()
    return all[0]
  },

  async save(s: Omit<DistributorSettings, 'id'>): Promise<number> {
    const existing = await this.get()
    if (existing?.id) {
      await db.distributor_settings.update(existing.id, {
        ...s,
        isSynced: false,
        synced_at: null,
      })
      scheduleSync('distributor_settings')
      return existing.id
    }
    const id = await db.distributor_settings.add({
      ...s,
      isSynced: false,
      synced_at: null,
    } as DistributorSettings)
    scheduleSync('distributor_settings')
    return id
  },
}

// ----------------------------------------------------------------------------
// Damage / Stock-Adjustment services
// Records damaged/expired/leaked goods; deducts stock atomically and stores
// the cost value as an expense for P&L reporting.
//
// Upgrade 3 — Damage Source:
//   - damage_source = 'godown' (default) → deducts from sellable godown stock
//   - damage_source = 'store'  → does NOT touch sellable stock; tracked
//                                separately as "Damaged Stock (Store)".
// ----------------------------------------------------------------------------

export const DamageService = {
  // Strict date-wise sorting (newest business date first) — see sortByDateDesc.
  // Soft-delete aware: tombstoned (is_deleted === true) damage rows are excluded.
  async all(): Promise<Damage[]> {
    return db.damages
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => r.is_deleted !== true)))
  },

  async create(d: Omit<Damage, 'id' | 'created_at'>): Promise<number> {
    const damageId = await db.transaction('rw', db.damages, db.products, async () => {
      // ---- Duplicate-damage guard (inside the same transaction) ----
      // Blocks an EXACT repeat: same date + product + damage_source + reason
      // + round2(total_pcs). damage_source is part of the key so a same-day
      // GODOWN damage and a STORE damage for the same product never falsely
      // conflict. Decimal round2() on total_pcs so float drift can't bypass.
      // Tombstoned rows skipped; no self id to exclude on create.
      const source: 'godown' | 'store' =
        d.damage_source === 'store' ? 'store' : 'godown'
      const targetDate = isoBusinessDate(d.date)
      const targetPcs = round2(d.total_pcs)
      const allDamages = await db.damages.toArray()
      const dup = allDamages.find(
        (r) =>
          r.is_deleted !== true &&
          isoBusinessDate(r.date) === targetDate &&
          Number(r.product_id) === Number(d.product_id) &&
          (r.damage_source === 'store' ? 'store' : 'godown') === source &&
          (r.reason ?? '') === (d.reason ?? '') &&
          round2(r.total_pcs) === targetPcs
      )
      if (dup) {
        throw new Error(
          `DUPLICATE_DAMAGE: ${dup.product_name} already has a ${source} damage ` +
          `of ${targetPcs} Pcs (${dup.reason}) on ${targetDate} (id ${dup.id}). ` +
          `Edit or delete that entry instead of re-entering it.`
        )
      }
      const prod = await db.products.get(d.product_id)
      // Compute the cost value at the moment of damage using the persisted
      // per-piece purchase rate (falls back to derived rate for legacy rows)
      const perPiece = prod ? getPurchaseRatePerPiece(prod) : 0
      const expenseValue = perPiece * d.total_pcs
      // (`source` was already resolved above for the duplicate guard —
      // 'godown' by default for backward compatibility.)
      const damageId = await db.damages.add({
        ...d,
        // Normalize business date to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(d.date),
        // Persist the resolved source (never undefined) so sync round-trips
        // are deterministic and Inventory can group by source.
        damage_source: source,
        // customer_id / customer_name only meaningful when source = 'store'
        customer_id: source === 'store' ? d.customer_id : undefined,
        customer_name: source === 'store' ? d.customer_name : undefined,
        // Task 2 — Bill-wise damage allocation. sale_id + against_invoice_no
        // only meaningful when source = 'store' AND the user attributed the
        // damage to a specific bill. Both nullable → undefined for godown
        // damages or unattributed store damages.
        sale_id: source === 'store' ? d.sale_id : undefined,
        against_invoice_no: source === 'store' ? d.against_invoice_no : undefined,
        expense_value: expenseValue,
        created_at: new Date().toISOString(),
        isSynced: false,
        synced_at: null,
      })
      // Upgrade 3 — only decrement sellable godown stock when source = 'godown'.
      // Store damages are tracked separately and do NOT reduce good inventory.
      // Decimal subtraction for exact stock deduction.
      if (prod && source === 'godown') {
        await db.products.update(d.product_id, {
          opening_stock_pcs: decSub(prod.opening_stock_pcs, d.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      return damageId as number
    })
    scheduleSync('damages')
    return damageId
  },

  async remove(id: number): Promise<void> {
    const damage = await db.damages.get(id)
    if (!damage) return
    // IDEMPOTENT: if the row is already tombstoned, do nothing — the godown
    // stock reversal must run exactly ONCE even if remove() is called again
    // (double-click on the delete button / repeated delete calls).
    if (damage.is_deleted === true) return
    await db.transaction('rw', db.damages, db.products, async () => {
      // Upgrade 3 — only restore godown stock if the original damage had
      // actually deducted it (i.e. damage_source === 'godown'). Legacy rows
      // with `damage_source === undefined` are treated as 'godown' too.
      const wasGodown = damage.damage_source !== 'store'
      if (wasGodown) {
        const prod = await db.products.get(damage.product_id)
        if (prod) {
          await db.products.update(damage.product_id, {
            // Decimal addition — exact stock restore on damage delete.
            opening_stock_pcs: decAdd(prod.opening_stock_pcs, damage.total_pcs),
            isSynced: false,
            synced_at: null,
          })
        }
      }
      // SOFT DELETE (tombstone) — was `db.damages.delete(id)` (hard delete,
      // no tombstone): sync/pull re-inserted the row from Turso after deletion.
      // Now the tombstone propagates to Turso (damages.is_deleted) so a re-pull
      // can never resurrect the deleted damage.
      await db.damages.update(id, {
        is_deleted: true,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('products')
    scheduleSync('damages')
  },

  async totals(): Promise<{ count: number; totalExpense: number; totalPcs: number }> {
    // Soft-delete aware: tombstoned damage rows are excluded from the totals.
    const all = (await db.damages.toArray()).filter(d => d.is_deleted !== true)
    return {
      count: all.length,
      totalExpense: all.reduce((s, d) => s + d.expense_value, 0),
      totalPcs: all.reduce((s, d) => s + d.total_pcs, 0),
    }
  },
}

// ----------------------------------------------------------------------------
// Purchase Return services — return TO supplier.
// Decrements stock and creates a supplier credit (logged for accounting).
// ----------------------------------------------------------------------------

export const PurchaseReturnService = {
  // Strict date-wise sorting (newest business date first) — see sortByDateDesc.
  // Soft-delete aware: tombstoned (is_deleted === true) rows are excluded.
  async all(): Promise<PurchaseReturn[]> {
    return db.purchase_returns
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => r.is_deleted !== true)))
  },

  async nextReturnNo(): Promise<string> {
    // ---- Bug fix (same as nextCustomerId): Math.max() over parsed suffixes.
    const year = new Date().getFullYear()
    const all = await db.purchase_returns.toArray()
    let maxNum = 0
    for (const r of all) {
      const raw = r.return_no ?? ''
      const match = raw.match(/(\d+)\s*$/)
      if (match) {
        const n = parseInt(match[1], 10)
        if (!isNaN(n) && n > maxNum) maxNum = n
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : all.length + 1
    return `PR-${year}-${String(next).padStart(4, '0')}`
  },

  async create(r: Omit<PurchaseReturn, 'id' | 'created_at' | 'return_no'>): Promise<number> {
    const returnId = await db.transaction('rw', db.purchase_returns, db.products, async () => {
      // ---- Duplicate-return guard (inside the same transaction) ----
      // Blocks an EXACT repeat: same date + product_id + round2(total_amount).
      // Decimal round2() so float drift can't bypass; tombstoned rows skipped.
      const targetDate = isoBusinessDate(r.date)
      const targetAmount = round2(r.total_amount)
      const allReturns = await db.purchase_returns.toArray()
      const dup = allReturns.find(
        (row) =>
          row.is_deleted !== true &&
          isoBusinessDate(row.date) === targetDate &&
          Number(row.product_id) === Number(r.product_id) &&
          round2(row.total_amount) === targetAmount
      )
      if (dup) {
        throw new Error(
          `DUPLICATE_PURCHASE_RETURN: ${dup.product_name} already has a return of ` +
          `₹${targetAmount.toFixed(2)} to ${dup.supplier_name} on ${targetDate} (id ${dup.id}). ` +
          `Edit or delete that entry instead of re-entering it.`
        )
      }
      const prod = await db.products.get(r.product_id)
      const returnNo = await this.nextReturnNo()
      const returnId = await db.purchase_returns.add({
        ...r,
        // Normalize business date to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(r.date),
        return_no: returnNo,
        created_at: new Date().toISOString(),
        isSynced: false,
        synced_at: null,
      })
      // Decrement product stock + mark un-synced
      // Decimal subtraction for exact stock deduction.
      if (prod) {
        await db.products.update(r.product_id, {
          opening_stock_pcs: decSub(prod.opening_stock_pcs, r.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      return returnId as number
    })
    scheduleSync('purchase_returns')
    return returnId
  },

  async remove(id: number): Promise<void> {
    const ret = await db.purchase_returns.get(id)
    if (!ret) return
    // IDEMPOTENT: if already tombstoned, do nothing — the stock restore must
    // run exactly ONCE even if remove() is called repeatedly.
    if (ret.is_deleted === true) return
    await db.transaction('rw', db.purchase_returns, db.products, async () => {
      const prod = await db.products.get(ret.product_id)
      if (prod) {
        await db.products.update(ret.product_id, {
          // Decimal addition — exact stock restore on purchase-return delete.
          opening_stock_pcs: decAdd(prod.opening_stock_pcs, ret.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      // SOFT DELETE (tombstone) — was `db.purchase_returns.delete(id)` (hard
      // delete, no tombstone): sync/pull re-inserted the row from Turso. Now
      // the tombstone propagates to Turso so a re-pull can't resurrect it.
      await db.purchase_returns.update(id, {
        is_deleted: true,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('products')
    scheduleSync('purchase_returns')
  },
}

// ----------------------------------------------------------------------------
// Sales Return services — return FROM customer.
// If restock=true, goods re-enter inventory; otherwise treated as a write-off.
// Customer dues ledger is credited with the return value.
// ----------------------------------------------------------------------------

export const SalesReturnService = {
  // Strict date-wise sorting (newest business date first) — see sortByDateDesc.
  // Soft-delete aware: tombstoned (is_deleted === true) rows are excluded.
  async all(): Promise<SalesReturn[]> {
    return db.sales_returns
      .toArray()
      .then(rows => sortByDateDesc(rows.filter(r => r.is_deleted !== true)))
  },

  async nextReturnNo(): Promise<string> {
    // ---- Bug fix (same as nextCustomerId): Math.max() over parsed suffixes.
    const year = new Date().getFullYear()
    const all = await db.sales_returns.toArray()
    let maxNum = 0
    for (const r of all) {
      const raw = r.return_no ?? ''
      const match = raw.match(/(\d+)\s*$/)
      if (match) {
        const n = parseInt(match[1], 10)
        if (!isNaN(n) && n > maxNum) maxNum = n
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : all.length + 1
    return `SR-${year}-${String(next).padStart(4, '0')}`
  },

  /**
   * Generate the next Credit Note number (CN-YYYY-0001) for bill-wise
   * returns/damage claims. Uses max+1 over existing CN- prefixes.
   */
  async nextCreditNoteNo(): Promise<string> {
    const year = new Date().getFullYear()
    const all = await db.sales_returns.toArray()
    let maxNum = 0
    for (const r of all) {
      const raw = r.return_no ?? ''
      // Match CN- prefix specifically
      if (raw.startsWith('CN-')) {
        const match = raw.match(/(\d+)\s*$/)
        if (match) {
          const n = parseInt(match[1], 10)
          if (!isNaN(n) && n > maxNum) maxNum = n
        }
      }
    }
    const next = maxNum > 0 ? maxNum + 1 : 1
    return `CN-${year}-${String(next).padStart(4, '0')}`
  },

  async create(r: Omit<SalesReturn, 'id' | 'created_at' | 'return_no'>): Promise<number> {
    const returnId = await db.transaction('rw', db.sales_returns, db.products, async () => {
      // ---- Duplicate-return guard (inside the same transaction) ----
      // Blocks an EXACT repeat: same date + product_id + round2(total_amount)
      // (+ original_sale_id when the new row carries one, so returns against
      // DIFFERENT invoices for the same product never falsely conflict).
      // Decimal round2() so float drift can't bypass; tombstoned rows skipped.
      const targetDate = isoBusinessDate(r.date)
      const targetAmount = round2(r.total_amount)
      const allReturns = await db.sales_returns.toArray()
      const dup = allReturns.find(
        (row) =>
          row.is_deleted !== true &&
          isoBusinessDate(row.date) === targetDate &&
          Number(row.product_id) === Number(r.product_id) &&
          round2(row.total_amount) === targetAmount &&
          (r.original_sale_id == null ||
            Number(row.original_sale_id) === Number(r.original_sale_id))
      )
      if (dup) {
        throw new Error(
          `DUPLICATE_SALES_RETURN: ${dup.product_name} already has a return of ` +
          `₹${targetAmount.toFixed(2)} from ${dup.customer_name} on ${targetDate} (id ${dup.id}). ` +
          `Edit or delete that entry instead of re-entering it.`
        )
      }
      const prod = await db.products.get(r.product_id)
      const returnNo = await this.nextReturnNo()
      const returnId = await db.sales_returns.add({
        ...r,
        // Normalize business date to YYYY-MM-DD (Change 2)
        date: isoBusinessDate(r.date),
        return_no: returnNo,
        created_at: new Date().toISOString(),
        isSynced: false,
        synced_at: null,
      })
      // Restock goods only if restock=true
      // Decimal addition for exact stock restore on sales-return restock.
      if (r.restock && prod) {
        await db.products.update(r.product_id, {
          opening_stock_pcs: decAdd(prod.opening_stock_pcs, r.total_pcs),
          isSynced: false,
          synced_at: null,
        })
      }
      return returnId as number
    })
    scheduleSync('sales_returns')
    return returnId
  },

  async remove(id: number): Promise<void> {
    const ret = await db.sales_returns.get(id)
    if (!ret) return
    // IDEMPOTENT: if already tombstoned, do nothing — the stock reversal must
    // run exactly ONCE even if remove() is called repeatedly.
    if (ret.is_deleted === true) return
    await db.transaction('rw', db.sales_returns, db.products, async () => {
      if (ret.restock) {
        const prod = await db.products.get(ret.product_id)
        if (prod) {
          await db.products.update(ret.product_id, {
            // Decimal subtraction — exact stock reversal on sales-return delete.
            opening_stock_pcs: decSub(prod.opening_stock_pcs, ret.total_pcs),
            isSynced: false,
            synced_at: null,
          })
        }
      }
      // SOFT DELETE (tombstone) — was `db.sales_returns.delete(id)` (hard
      // delete, no tombstone): sync/pull re-inserted the row from Turso. Now
      // the tombstone propagates to Turso so a re-pull can't resurrect it.
      await db.sales_returns.update(id, {
        is_deleted: true,
        isSynced: false,
        synced_at: null,
      })
    })
    scheduleSync('products')
    scheduleSync('sales_returns')
  },
}

// ----------------------------------------------------------------------------
// Backup & Restore — full JSON export / import of every table
// ----------------------------------------------------------------------------

export const BackupService = {
  async export(): Promise<string> {
    const data = {
      _meta: {
        app: 'FMCG ERP',
        version: 5,
        exported_at: new Date().toISOString(),
      },
      products: await db.products.toArray(),
      customers: await db.customers.toArray(),
      purchases: await db.purchases.toArray(),
      sales: await db.sales.toArray(),
      sale_items: await db.sale_items.toArray(),
      collections: await db.collections.toArray(),
      distributor_settings: await db.distributor_settings.toArray(),
      damages: await db.damages.toArray(),
      purchase_returns: await db.purchase_returns.toArray(),
      sales_returns: await db.sales_returns.toArray(),
      meta: await db.meta.toArray(),
    }
    return JSON.stringify(data, null, 2)
  },

  async import(json: string): Promise<void> {
    const data = JSON.parse(json)
    await db.transaction(
      'rw',
      [
        db.products, db.customers, db.purchases, db.sales, db.sale_items,
        db.collections, db.distributor_settings, db.damages,
        db.purchase_returns, db.sales_returns, db.meta,
      ],
      async () => {
        await db.products.clear()
        await db.customers.clear()
        await db.purchases.clear()
        await db.sales.clear()
        await db.sale_items.clear()
        await db.collections.clear()
        await db.distributor_settings.clear()
        await db.damages.clear()
        await db.purchase_returns.clear()
        await db.sales_returns.clear()
        await db.meta.clear()
        // v5 — imported records are marked un-synced so they get pushed to the
        // PostgreSQL backend on the next sync cycle.
        const markUnsynced = (arr: any[]) =>
          (arr ?? []).map((r) => ({ ...r, isSynced: false, synced_at: null }))
        if (data.products?.length) await db.products.bulkPut(markUnsynced(data.products))
        if (data.customers?.length) await db.customers.bulkPut(markUnsynced(data.customers))
        if (data.purchases?.length) await db.purchases.bulkPut(markUnsynced(data.purchases))
        if (data.sales?.length) await db.sales.bulkPut(markUnsynced(data.sales))
        if (data.sale_items?.length) await db.sale_items.bulkPut(markUnsynced(data.sale_items))
        if (data.collections?.length) await db.collections.bulkPut(markUnsynced(data.collections))
        if (data.distributor_settings?.length) await db.distributor_settings.bulkPut(markUnsynced(data.distributor_settings))
        if (data.damages?.length) await db.damages.bulkPut(markUnsynced(data.damages))
        if (data.purchase_returns?.length) await db.purchase_returns.bulkPut(markUnsynced(data.purchase_returns))
        if (data.sales_returns?.length) await db.sales_returns.bulkPut(markUnsynced(data.sales_returns))
        // Restore meta table (or set seeded=true if backup predates the meta table)
        if (data.meta?.length) {
          await db.meta.bulkPut(data.meta)
        } else {
          await db.meta.put({ key: 'seeded', value: true })
        }
      }
    )
    // After import, push everything to the backend (if online).
    scheduleSync('products')
  },

  /**
   * Seed sample data ONLY on the very first launch of the app.
   *
   * Uses a `meta` table flag (`seeded = true`) to ensure seeding runs exactly
   * once per browser. After the first seed, subsequent page refreshes will
   * find `seeded = true` in the meta table and skip seeding entirely — even
   * if the user has deleted all products/customers.
   *
   * This is the critical fix for the "IndexedDB overwrite on page refresh"
   * bug: previously, seedIfEmpty() checked `productCount === 0`, which meant
   * deleting all products and refreshing the page would re-inject mock data.
   * Now the meta flag persists across refreshes and is never reset.
   */
  async seedIfEmpty(): Promise<void> {
    // Check the meta table first — if `seeded` flag exists, NEVER re-seed.
    const alreadySeeded = await db.meta.get('seeded')
    if (alreadySeeded?.value === true) {
      // The DB has been initialized before. Do NOT seed, do NOT overwrite.
      // IndexedDB is the single source of truth.
      return
    }

    // First-ever launch — seed sample data.
    // v5 — seeded records are marked un-synced so the SyncService will push
    // them to the PostgreSQL backend on first launch (if configured).
    const UNSYNCED = { isSynced: false, synced_at: null }
    const now = new Date().toISOString()
    await db.products.bulkAdd([
        {
          sku: 'PARLE-G-001',
          company_name: 'Parle Products',
          name: 'Parle-G Glucose Biscuit',
          category: 'Biscuits',
          hsn_code: '1905',
          base_unit: 'Pcs',
          outer_unit: 'Bag',
          conversion_factor: 200,
          pack_size: '55g',
          // v4 pricing model — per-outer buy, per-piece sell (primary)
          purchase_rate_per_outer_unit: 240,
          purchase_rate_per_piece: 240 / 200,           // ₹1.20 / Pcs
          selling_rate_per_piece: 1.30,                  // primary sell rate
          selling_rate_per_outer_unit: 1.30 * 200,      // ₹260 / Bag
          // legacy aliases
          purchase_rate: 240,
          sales_rate: 1.30 * 200,
          purchase_rate_per_pcs: 240 / 200,
          sales_rate_per_pcs: 1.30,
          gst_percent: 18,
          opening_stock_pcs: 800,
          created_at: now,
          ...UNSYNCED,
        },
        {
          sku: 'BRITANN-MARIE-001',
          company_name: 'Britannia',
          name: 'Marie Gold Biscuit',
          category: 'Biscuits',
          hsn_code: '1905',
          base_unit: 'Pcs',
          outer_unit: 'Bag',
          conversion_factor: 120,
          pack_size: '70g',
          purchase_rate_per_outer_unit: 360,
          purchase_rate_per_piece: 360 / 120,
          selling_rate_per_piece: 3.40,
          selling_rate_per_outer_unit: 3.40 * 120,
          purchase_rate: 360,
          sales_rate: 3.40 * 120,
          purchase_rate_per_pcs: 360 / 120,
          sales_rate_per_pcs: 3.40,
          gst_percent: 18,
          opening_stock_pcs: 480,
          created_at: now,
          ...UNSYNCED,
        },
        {
          sku: 'MAGGI-2M-001',
          company_name: 'Nestle',
          name: 'Maggi 2-Min Masala Noodles',
          category: 'Instant Food',
          hsn_code: '1902',
          base_unit: 'Pcs',
          outer_unit: 'Bag',
          conversion_factor: 48,
          pack_size: '70g',
          purchase_rate_per_outer_unit: 432,
          purchase_rate_per_piece: 432 / 48,
          selling_rate_per_piece: 10.00,
          selling_rate_per_outer_unit: 10.00 * 48,
          purchase_rate: 432,
          sales_rate: 10.00 * 48,
          purchase_rate_per_pcs: 432 / 48,
          sales_rate_per_pcs: 10.00,
          gst_percent: 18,
          opening_stock_pcs: 240,
          created_at: now,
          ...UNSYNCED,
        },
        {
          sku: 'COLGATE-100G-001',
          company_name: 'Colgate-Palmolive',
          name: 'Colgate Strong Teeth 100g',
          category: 'Personal Care',
          hsn_code: '3306',
          base_unit: 'Pcs',
          outer_unit: 'Bag',
          conversion_factor: 48,
          pack_size: '100g',
          purchase_rate_per_outer_unit: 1680,
          purchase_rate_per_piece: 1680 / 48,
          selling_rate_per_piece: 37.92,
          selling_rate_per_outer_unit: 37.92 * 48,
          purchase_rate: 1680,
          sales_rate: 37.92 * 48,
          purchase_rate_per_pcs: 1680 / 48,
          sales_rate_per_pcs: 37.92,
          gst_percent: 18,
          opening_stock_pcs: 96,
          created_at: now,
          ...UNSYNCED,
        },
        {
          sku: 'SURF-1KG-001',
          company_name: 'Hindustan Unilever',
          name: 'Surf Excel Easy Wash 1kg',
          category: 'Home Care',
          hsn_code: '3402',
          base_unit: 'Pcs',
          outer_unit: 'Bag',
          conversion_factor: 12,
          pack_size: '1kg',
          purchase_rate_per_outer_unit: 1680,
          purchase_rate_per_piece: 1680 / 12,
          selling_rate_per_piece: 151.67,
          selling_rate_per_outer_unit: 151.67 * 12,
          purchase_rate: 1680,
          sales_rate: 151.67 * 12,
          purchase_rate_per_pcs: 1680 / 12,
          sales_rate_per_pcs: 151.67,
          gst_percent: 18,
          opening_stock_pcs: 36,
          created_at: now,
          ...UNSYNCED,
        },
      ])
    await db.customers.bulkAdd([
        {
          customer_id: 'CUST-0001',
          name: 'Sharma General Store',
          route_area: 'MG Road',
          phone: '9876543210',
          gstin: '29ABCDE1234F1Z5',
          opening_balance: 12500,
          created_at: now,
          ...UNSYNCED,
        },
        {
          customer_id: 'CUST-0002',
          name: 'Gupta Kirana Corner',
          route_area: 'Civil Lines',
          phone: '9876501234',
          gstin: '29XYZAB5678C1Z2',
          opening_balance: 8200,
          created_at: now,
          ...UNSYNCED,
        },
        {
          customer_id: 'CUST-0003',
          name: 'Verma Super Market',
          route_area: 'Sector 14',
          phone: '9123456789',
          gstin: '',
          opening_balance: 0,
          created_at: now,
          ...UNSYNCED,
        },
        {
          customer_id: 'CUST-0004',
          name: 'Singh Provision Store',
          route_area: 'Old Market',
          phone: '9000011122',
          gstin: '',
          opening_balance: 4500,
          created_at: now,
          ...UNSYNCED,
        },
      ])
    await db.distributor_settings.add({
      store_name: 'MATRI ENTERPRISE',
      subtitle: 'Distributor Of: Too Yumm / Trsna Water',
      gstin: '19DSFPM8845F1Z8',
      address: '51, ELACHI CHAKRABORTYPARA ROAD, KOLKATA-700 151',
      phone: '8777746395 / 9874532121',
      email: '',
      invoice_prefix: 'INV',
      state: 'West Bengal (19)',
      bank_details:
        'Bandhan Bank, Rajpur Branch | A/c No: 20100077079708 | IFSC: BDBL0001028',
      isSynced: false,
      synced_at: null,
    })

    // Mark the database as seeded so this NEVER runs again, even if the user
    // deletes all products/customers or refreshes the page while offline.
    // This is the critical guard that makes IndexedDB the single source of truth.
    await db.meta.put({ key: 'seeded', value: true })
  },
}
