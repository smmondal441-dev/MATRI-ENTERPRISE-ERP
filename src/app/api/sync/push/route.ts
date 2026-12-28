// ============================================================================
// POST /api/sync/push — DYNAMIC UPSERT ROUTER
// ----------------------------------------------------------------------------
// Replaces 10 hardcoded upsert functions with a single generic dynamicUpsert()
// that auto-maps snake_case → camelCase + auto-coerces types using convention.
//
// When you add a new column to schema.prisma, the dynamic mapper automatically
// passes it through — zero code changes needed here. Just run:
//   prisma generate + db:push-turso
// ============================================================================

import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { normalizeBillNo, normalizePartyName, similarPartyName } from '@/lib/utils/normalize'

export const dynamic = 'force-dynamic'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface BatchPayload {
  products?: any[]
  customers?: any[]
  purchases?: any[]
  sales?: any[]
  sale_items?: any[]
  collections?: any[]
  distributor_settings?: any[]
  damages?: any[]
  purchase_returns?: any[]
  sales_returns?: any[]
}

interface SyncResult {
  count: number
  ids: (number | string)[]
}

interface PushResponse {
  success: boolean
  results: Record<string, SyncResult>
  errors: { entity: string; id?: number | string; message: string }[]
}

function bigIntReplacer(_key: string, value: any): any {
  if (typeof value === 'bigint') return value.toString()
  return value
}

// ----------------------------------------------------------------------------
// Type coercion helpers
// ----------------------------------------------------------------------------

function toBigInt(val: any, fallback: bigint = BigInt(0)): bigint {
  if (typeof val === 'bigint') return val
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  if (isNaN(n)) return fallback
  return BigInt(Math.trunc(n))
}

function toNullableBigInt(val: any): bigint | null {
  if (val === null || val === undefined || val === '') return null
  if (typeof val === 'bigint') return val
  const n = Number(val)
  if (isNaN(n)) return null
  return BigInt(Math.trunc(n))
}

function toNum(val: any, fallback = 0): number {
  if (typeof val === 'bigint') return Number(val)
  const n = Number(val)
  return isNaN(n) ? fallback : n
}

function toStr(val: any, fallback = ''): string {
  if (val === null || val === undefined) return fallback
  return String(val)
}

function toNullableStr(val: any): string | null {
  if (val === null || val === undefined || val === '') return null
  return String(val)
}

function toDate(val: any): Date {
  if (val) {
    const d = new Date(val)
    if (!isNaN(d.getTime())) return new Date(d.toISOString())
  }
  return new Date()
}

function isoDateOnly(val: any): string {
  if (val === null || val === undefined || val === '') return ''
  return String(val).slice(0, 10)
}

function nullableIsoDateOnly(val: any): string | null {
  if (val === null || val === undefined || val === '') return null
  return String(val).slice(0, 10)
}

// ----------------------------------------------------------------------------
// SNAKE_CASE → CAMELCASE converter
// ----------------------------------------------------------------------------
// "customer_type" → "customerType"
// "is_deleted" → "isDeleted"
// "bill_allocations" → "billAllocations"
// "against_invoice_no" → "againstInvoiceNo"
// ----------------------------------------------------------------------------

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
}

// ----------------------------------------------------------------------------
// CONVENTION-BASED TYPE INFERENCE  (v2)
// ----------------------------------------------------------------------------
// Same convention-based inference as before, but with three new escape hatches
// that fix the Vercel production errors:
//
//   1. ENTITY_FIELD_OVERRIDES — per-entity type override for fields whose
//      name matches the BigInt convention but is actually a String.
//      Example: Customer.customerId is "CUST-0246" (String), while
//      Sale.customerId / Collection.customerId / SalesReturn.customerId
//      are BigInt FKs. Without the override, the convention treats every
//      "customerId" as BigInt and corrupts the Customer table.
//
//   2. ENTITY_KEY_RENAMES — per-entity key rename for cases where Dexie's
//      snake_case column name doesn't match Prisma's expected key.
//      Example: sale_items in Dexie stores the parent sale FK as
//      "sale_id" (because Dexie uses the sale's auto-increment id which
//      IS its localId), but Prisma's SaleItem model expects
//      "saleLocalId" (mapped from column "sale_local_id"). Without the
//      rename, the mapper passes saleId=<bigint> but never sets
//      saleLocalId → Prisma throws "Argument saleLocalId is missing."
//
//   3. ENTITY_NULLABLE_STRINGS — per-entity allowlist of String columns
//      that genuinely accept NULL. Every other String column is treated
//      as non-null and defaults to "" (empty string) when null/undefined/
//      empty, preventing "Argument X must not be null" errors on
//      non-null String columns like Product.hsnCode,
//      DistributorSetting.email, SaleItem.hsnCode, etc.
// ----------------------------------------------------------------------------

// Fields that should be STRIPPED from the payload (server manages these).
// `allow_duplicate` / `allowDuplicate` are REQUEST-ONLY flags — they are read
// by the server-side duplicate guard (purchases) but must NEVER reach the
// Prisma upsert (no such column exists in prisma/schema.prisma → unknown
// argument → PrismaClientValidationError).
const STRIP_FIELDS = new Set([
  'isSynced', 'synced_at', 'is_synced',
  'id', // the Dexie auto-increment id — we use localId instead
  'allow_duplicate', 'allowDuplicate',
])

// BigInt field name patterns (by suffix or exact match).
// NOTE: `customerId` is intentionally NOT here — it is a String on Customer
// ("CUST-0246") but a BigInt FK on Sale / Collection / SalesReturn / Damage.
// It is resolved via ENTITY_FIELD_OVERRIDES below.
const BIGINT_FIELDS = new Set([
  'localId', 'productId', 'saleLocalId', 'saleId',
  'originalPurchaseId', 'originalSaleId', 'entityId', 'recordCount',
])

// Per-entity field type overrides — applied BEFORE the convention rules.
// 'string' forces String coercion; 'bigint' forces BigInt coercion.
const ENTITY_FIELD_OVERRIDES: Record<string, Record<string, 'string' | 'bigint'>> = {
  // Customer.customerId = "CUST-0246" — String, NOT a BigInt FK.
  // Sale/Collection/SalesReturn/Damage.customerId are BigInt — handled by
  // the default convention (endsWith('Id')) since they have no override here.
  customers: { customerId: 'string' },
}

// Per-entity key renames — applied BEFORE type coercion.
// Maps the snake_case key as it appears in the Dexie record to the camelCase
// key Prisma expects.
const ENTITY_KEY_RENAMES: Record<string, Record<string, string>> = {
  // Dexie stores parent sale FK as "sale_id"; Prisma SaleItem expects
  // "saleLocalId" (column "sale_local_id"). Without this rename,
  // dynamicUpsert sets data.saleId=<bigint> and Prisma throws
  // "Argument saleLocalId is missing."
  sale_items: { sale_id: 'saleLocalId' },
}

// Per-entity allowlist of String columns that genuinely accept NULL.
// Any String column NOT listed here defaults to "" instead of null when the
// incoming value is null/undefined/empty. This prevents Prisma's
// "Argument X must not be null" error on non-null String columns like
// Product.hsnCode, DistributorSetting.email, SaleItem.hsnCode, etc.
//
// Note: mfgDate / expiryDate are handled separately by isBusinessDateField
// and accept null regardless of this list.
const ENTITY_NULLABLE_STRINGS: Record<string, Set<string>> = {
  products:            new Set(['category', 'packSize']),
  customers:           new Set(['gstin', 'billNumber', 'customerType', 'route']),
  purchases:           new Set(['supplierGstin']),
  sales:               new Set(),
  sale_items:          new Set(),
  collections:         new Set(['notes', 'billAllocations']),
  distributor_settings: new Set(['subtitle', 'logoUrl', 'bankDetails', 'printFormat']),
  // NOTE: Damage.reason is NON-NULL String in the schema — do NOT list it here.
  // customerName is nullable (optional String? on Damage model) — listed so
  // null passes through unchanged instead of being coerced to "".
  damages:             new Set(['notes', 'againstInvoiceNo', 'customerName']),
  purchase_returns:    new Set(['supplierGstin', 'reason']),
  sales_returns:       new Set(['reason', 'returnType']),
}

function isBigIntField(camelName: string): boolean {
  if (BIGINT_FIELDS.has(camelName)) return true
  // Any field ending in "Id" (camelCase) that's NOT in STRIP_FIELDS
  if (camelName.endsWith('Id') && !STRIP_FIELDS.has(camelName)) return true
  return false
}

// ----------------------------------------------------------------------------
// Boolean detection + strict coercion
// ----------------------------------------------------------------------------
// Prisma Boolean columns in this schema:
//   Product.isLoose, Product.isDeleted
//   Customer.isDeleted
//   Purchase.isDeleted
//   Sale.isDeleted
//   SaleItem.isDeleted
//   Collection.isDeleted   ← NEW (tombstone soft-delete)
//   Damage.isDeleted       ← NEW (tombstone soft-delete)
//   Damage.damageSource  ← String, NOT Boolean (do not coerce)
//   PurchaseReturn.isDeleted ← NEW (tombstone soft-delete)
//   SalesReturn.restock  ← Boolean (the one that was failing before this fix)
//   SalesReturn.isDeleted (via the convention `is*` prefix)
//
// All four NEW is_deleted columns flow through isBooleanField() below
// (camelKey 'isDeleted' starts with 'is' + uppercase letter) and are
// strictly coerced via toBool(rawVal) — true/"true"/1/"1" → true,
// false/"false"/0/"0"/undefined → false. The Dexie client sends the
// snake_case key `is_deleted`; snakeToCamel converts it to `isDeleted`
// before the boolean check, so NO per-entity override is needed.
//
// `isBooleanField()` previously only matched fields starting with `is`, which
// meant `restock` fell through to the String fallback and got coerced to the
// string "false" → Prisma validation error. We now explicitly include
// `restock` (and any future non-`is`-prefixed Boolean column) in the set.
// ----------------------------------------------------------------------------

// Boolean fields that don't follow the `is*` naming convention.
const EXPLICIT_BOOLEAN_FIELDS = new Set<string>([
  'restock', // SalesReturn.restock
])

function isBooleanField(camelName: string): boolean {
  if (EXPLICIT_BOOLEAN_FIELDS.has(camelName)) return true
  return camelName.startsWith('is') && camelName.length > 2 &&
    camelName[2] === camelName[2].toUpperCase()
}

/**
 * Strict boolean coercion. Accepts true/"true"/1/"1" → true,
 * false/"false"/0/"0"/null/undefined/"" → false. Any other value falls back
 * to the provided default (false by default). This is critical because
 * `Boolean("false")` returns true (non-empty string is truthy) — the previous
 * `Boolean(rawVal ?? false)` call corrupted SalesReturn.restock whenever a
 * string "false" came through the wire from Dexie sync.
 */
function toBool(val: unknown, fallback = false): boolean {
  if (val === true || val === 'true' || val === 1 || val === '1') return true
  if (val === false || val === 'false' || val === 0 || val === '0') return false
  if (val === null || val === undefined || val === '') return fallback
  // Any other value — fall back to the default rather than guessing.
  return fallback
}

function isDateField(camelName: string): boolean {
  return camelName === 'createdAt' || camelName === 'syncedAt'
}

function isBusinessDateField(snakeName: string): boolean {
  return snakeName === 'date' || snakeName === 'mfg_date' ||
    snakeName === 'expiry_date'
}

function isFloatField(camelName: string, snakeName: string): boolean {
  const floatSuffixes = ['Amount', 'Rate', 'Pcs', 'Qty', 'Value', 'Percent',
    'Factor', 'Balance', 'ExpenseValue', 'BagValue', 'MarginPercent']
  const floatExact = new Set([
    'subtotal', 'cgst', 'sgst', 'total', 'rate', 'openingStockPcs',
    'conversionFactor', 'gstPercent', 'purchaseRate', 'salesRate',
    'purchaseRatePerPcs', 'salesRatePerPcs', 'purchaseRatePerPiece',
    'sellingRatePerPiece', 'purchaseRatePerOuterUnit',
    'sellingRatePerOuterUnit', 'openingBalance', 'paidAmount',
    'totalAmount', 'totalProfit', 'itemProfit', 'itemMarginPercent',
    'taxableAmount', 'totalMarginPercent', 'bagQty', 'pcsQty', 'totalPcs',
    'quantityPcs', 'salesRatePerPcs', 'purchaseRatePerPcs',
    'expenseValue', 'amount', 'openingStockPcs',
  ])
  if (floatExact.has(camelName)) return true
  return floatSuffixes.some(s => camelName.endsWith(s))
}

// ----------------------------------------------------------------------------
// DYNAMIC UPSERT — the single generic function that replaces all 10 handlers
// ----------------------------------------------------------------------------

/**
 * Dynamically maps a snake_case client record to a camelCase Prisma data
 * object, coercing types by convention + per-entity overrides. Then upserts
 * via the given Prisma model delegate.
 *
 * Three layers of type resolution (in priority order):
 *   1. ENTITY_FIELD_OVERRIDES — explicit per-entity overrides (e.g. Customer.
 *      customerId is String, not BigInt)
 *   2. ENTITY_KEY_RENAMES — per-entity snake_case key → camelCase Prisma key
 *      (e.g. sale_items.sale_id → saleLocalId)
 *   3. Convention rules — isBigIntField / isBooleanField / isFloatField /
 *      isDateField / isBusinessDateField / String fallback
 *
 * String fallback respects ENTITY_NULLABLE_STRINGS — fields in the allowlist
 * accept null; all other String columns default to "" when value is
 * null/undefined/empty (prevents Prisma "must not be null" errors).
 *
 * @param rec        - The raw client record (snake_case keys)
 * @param model       - The Prisma model delegate (e.g. db.product)
 * @param entityName - The batch key (e.g. "sale_items", "customers") —
 *                     used to resolve per-entity overrides & key renames
 * @returns          - The localId as a number (for the client's markSynced)
 */
async function dynamicUpsert(
  rec: any,
  model: any,
  entityName: string,
): Promise<number> {
  const localId = toBigInt(rec.id)
  const data: Record<string, any> = { localId }

  // Per-entity config snapshots (lookup once per record)
  const fieldOverrides   = ENTITY_FIELD_OVERRIDES[entityName] ?? {}
  const keyRenames       = ENTITY_KEY_RENAMES[entityName] ?? {}
  const nullableStrings  = ENTITY_NULLABLE_STRINGS[entityName] ?? new Set<string>()

  for (const snakeKey of Object.keys(rec)) {
    // Skip stripped fields (by snake_case OR camelCase form)
    if (STRIP_FIELDS.has(snakeKey) || STRIP_FIELDS.has(snakeToCamel(snakeKey))) continue

    // Apply per-entity key rename FIRST — e.g. sale_items.sale_id → saleLocalId
    const camelKey = keyRenames[snakeKey] ?? snakeToCamel(snakeKey)
    const rawVal = rec[snakeKey]

    // Skip undefined values (don't send them to Prisma)
    if (rawVal === undefined) continue

    // ---- Type resolution: override → convention ----
    const override = fieldOverrides[camelKey]

    if (override === 'string') {
      // Explicit String override (e.g. Customer.customerId = "CUST-0246").
      // Treat as a non-null String — default to "" when missing.
      data[camelKey] = (rawVal === null || rawVal === undefined) ? '' : String(rawVal)
    } else if (override === 'bigint') {
      // Explicit BigInt override (nullable when value is null/empty)
      data[camelKey] = (rawVal === null || rawVal === '') ? null : toBigInt(rawVal)
    } else if (isBigIntField(camelKey)) {
      // Nullable BigInt fields (saleId on Damage, originalPurchaseId, etc.)
      data[camelKey] = (rawVal === null || rawVal === '') ? null : toBigInt(rawVal)
    } else if (isBooleanField(camelKey)) {
      // Strict boolean coercion — see toBool() for the full value matrix.
      // Critical: `Boolean("false")` returns true (non-empty string is
      // truthy), so the previous `Boolean(rawVal ?? false)` corrupted
      // SalesReturn.restock whenever Dexie sent the string "false".
      data[camelKey] = toBool(rawVal)
    } else if (isDateField(camelKey)) {
      data[camelKey] = toDate(rawVal)
    } else if (isBusinessDateField(snakeKey)) {
      // Business dates are String columns (YYYY-MM-DD).
      // `date` is NON-NULL on Sale, Purchase, Damage, PurchaseReturn,
      // SalesReturn — passing null/"" causes PrismaClientValidationError.
      // Use a safe fallback: derive from created_at or Date.now().
      // `mfg_date` / `expiry_date` are nullable (String? on Purchase) —
      // null is valid for them.
      if (snakeKey === 'date') {
        data[camelKey] =
          rawVal && String(rawVal).trim()
            ? isoDateOnly(rawVal)
            : new Date(rec.created_at || Date.now()).toISOString().slice(0, 10)
      } else {
        // mfg_date / expiry_date — nullable, null is fine
        data[camelKey] = (rawVal === null || rawVal === undefined || rawVal === '')
          ? null : isoDateOnly(rawVal)
      }
    } else if (isFloatField(camelKey, snakeKey)) {
      data[camelKey] = rawVal === null ? null : toNum(rawVal)
    } else {
      // String field — check per-entity nullable allowlist.
      // If the column accepts NULL (per Prisma schema), pass null through.
      // Otherwise default to "" to satisfy non-null String constraints.
      const isNullable = nullableStrings.has(camelKey)
      if (rawVal === null || rawVal === undefined || rawVal === '') {
        data[camelKey] = isNullable ? null : ''
      } else {
        data[camelKey] = String(rawVal)
      }
    }
  }

  // Always set syncedAt
  data.syncedAt = new Date()

  // NOTE — sale header edits must NOT wipe server sale_items.
  // The old unconditional `db.saleItem.deleteMany({ where: { saleLocalId } })`
  // here was a DATA-LOSS bug: pushing a sale-header edit with zero (or only
  // a few pending) sale_items in the batch deleted ALL already-synced server
  // sale_items for that sale. Since the local copies were isSynced=true, they
  // were never re-pushed → the line items were permanently lost on Turso.
  // Each SaleItem is now upserted independently below via its own localId
  // identity (`where: { localId }`), and SaleService.update() locally
  // soft-deletes old items (is_deleted tombstones) which are pushed as their
  // own rows — so the server reflects exactly what the client has.

  await model.upsert({
    where: { localId },
    create: data,
    update: data,
  })

  return Number(localId)
}

// ----------------------------------------------------------------------------
// SERVER-SIDE DUPLICATE-PURCHASE GUARD (last line of defense)
// ----------------------------------------------------------------------------
// The client-side guards (repository.ts assertNoDuplicateRow/Bill) normally
// catch duplicates BEFORE they insert locally. This guard catches the paths
// that bypass the UI: direct API pushes, BackupService imports, multi-device
// collisions. It is deliberately CONSERVATIVE so it can never break a
// legitimate push:
//
//   • TOMBSTONES ALWAYS PASS — records with is_deleted = true skip the check
//     entirely (deletes must propagate unconditionally).
//   • OPERATOR-CONFIRMED ROWS PASS — a request-only `allow_duplicate` flag
//     (stamped on the Dexie row only after the operator explicitly confirmed
//     the duplicate warning in the UI) skips the check. The flag is STRIPPED
//     before dynamicUpsert() — it is NOT a schema column.
//   • EDITS NEVER BLOCK THEMSELVES — the record's own localId is excluded from
//     the candidate comparison, and every OTHER localId pushed in the SAME
//     batch is excluded too (a 7-line vendor invoice legitimately shares one
//     bill_no across its lines within a single createBatch push).
//   • QUERY is a narrow Prisma findMany on exact camelCase field names
//     verified against prisma/schema.prisma — `date` (String), `productId`
//     (BigInt), `isDeleted: false` (Boolean) — then normalization + integer-
//     cents comparison happens in TypeScript (SQLite SQL has no
//     normalizeBillNo()).
//   • FAILURE MODE IS STRUCTURED — a duplicate throws a clean
//     DUPLICATE_PURCHASE_BLOCKED error which the per-record try/catch in the
//     POST loop converts into an entry in `errors[]` (HTTP 200). The rest of
//     the batch still syncs; SyncService quarantines (never deletes/wipes)
//     the local row and the operator resolves it locally.
// ----------------------------------------------------------------------------

interface PurchaseCandidate {
  localId: bigint | number
  billNo: string
  supplierName: string
  date: string
  totalPcs: number
  totalAmount: number
  productSku: string
}

async function assertNoServerDuplicatePurchase(
  rec: any,
  ownLocalId: bigint,
  batchLocalIds: Set<string>
): Promise<void> {
  // Tombstones and operator-confirmed rows always pass.
  if (toBool(rec.is_deleted)) return
  if (toBool(rec.allow_duplicate ?? rec.allowDuplicate)) return

  const billNorm = normalizeBillNo(rec.bill_no)
  const supplierNorm = normalizePartyName(rec.supplier_name)
  const dateStr = isoDateOnly(rec.date) || new Date(rec.created_at || Date.now()).toISOString().slice(0, 10)
  const centsAmount = Math.round(toNum(rec.total_amount) * 100)
  const pcs = toNum(rec.total_pcs)

  // Narrow indexed-ish filter using EXACT Prisma field names from
  // prisma/schema.prisma (date: String, productId: BigInt, isDeleted: Boolean).
  // For the bill-level rule all lines of the same bill share date, so the
  // product filter is only used for the row-level (blank bill_no) rule.
  const where: any = { date: dateStr, isDeleted: false }
  if (!billNorm) where.productId = toBigInt(rec.product_id)

  const candidates: PurchaseCandidate[] = await db.purchase.findMany({
    where,
    select: {
      localId: true, billNo: true, supplierName: true, date: true,
      totalPcs: true, totalAmount: true, productSku: true,
    },
  })

  // Exclude: the row being pushed (edit) and its same-batch siblings
  // (multi-line invoices share bill_no legitimately within one push).
  const relevant = candidates.filter(
    (c) =>
      String(c.localId) !== String(ownLocalId) &&
      !batchLocalIds.has(String(c.localId))
  )

  for (const c of relevant) {
    const cBill = normalizeBillNo(c.billNo)
    const cSupplier = normalizePartyName(c.supplierName)

    if (billNorm) {
      // Bill-level rule (mirrors repository.ts assertNoDuplicateBill):
      // EXACT tier — normalized bill + supplier + date.
      if (cBill === billNorm && cSupplier === supplierNorm) {
        throw new Error(
          `DUPLICATE_PURCHASE_BLOCKED: Bill no ${billNorm} from ` +
          `"${c.supplierName}" dated ${dateStr} already exists on the server ` +
          `(sku ${c.productSku}, localId ${c.localId}). If this is a genuine ` +
          `repeat purchase, confirm it in the app so it re-pushes with the ` +
          `allow_duplicate flag.`
        )
      }
      // NEAR tier — same bill + date, supplier only fuzzy-similar (typo).
      if (
        cBill === billNorm &&
        cSupplier !== supplierNorm &&
        similarPartyName(c.supplierName, rec.supplier_name)
      ) {
        throw new Error(
          `DUPLICATE_PURCHASE_BLOCKED: Bill no ${billNorm} dated ${dateStr} is ` +
          `already recorded on the server under the supplier ` +
          `"${c.supplierName}" (vs "${toStr(rec.supplier_name)}" — possible ` +
          `spelling variant, localId ${c.localId}). Correct the supplier name or ` +
          `confirm the duplicate in the app.`
        )
      }
    } else {
      // Row-level rule for blank bill_no cash purchases (mirrors
      // repository.ts assertNoDuplicateRow): supplier + date + product +
      // total_pcs + integer-cents total_amount — all five must repeat.
      if (
        cSupplier === supplierNorm &&
        String(c.date).slice(0, 10) === dateStr &&
        Math.round(toNum(c.totalPcs) * 100) === Math.round(pcs * 100) &&
        Math.round(toNum(c.totalAmount) * 100) === centsAmount
      ) {
        throw new Error(
          `DUPLICATE_PURCHASE_BLOCKED: "${c.supplierName}" already has a ` +
          `cash purchase (no bill no) of the same product (${pcs} pcs, ` +
          `₹${(centsAmount / 100).toFixed(2)}) on ${dateStr} on the server ` +
          `(localId ${c.localId}). If this is a genuine repeat, confirm it ` +
          `in the app so it re-pushes with the allow_duplicate flag.`
        )
      }
    }
  }
}

// ----------------------------------------------------------------------------
// Entity name → Prisma model delegate map
// ----------------------------------------------------------------------------

const MODEL_MAP: Record<string, any> = {
  products: db.product,
  customers: db.customer,
  purchases: db.purchase,
  sales: db.sale,
  sale_items: db.saleItem,
  collections: db.collection,
  distributor_settings: db.distributorSetting,
  damages: db.damage,
  purchase_returns: db.purchaseReturn,
  sales_returns: db.salesReturn,
}

// ----------------------------------------------------------------------------
// POST handler
// ----------------------------------------------------------------------------

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as
    | { batches?: BatchPayload }
    | null

  if (!body?.batches) {
    return NextResponse.json(
      { success: false, error: 'Missing `batches` in request body' },
      { status: 400 }
    )
  }

  const batches = body.batches
  const results: Record<string, SyncResult> = {}
  const errors: PushResponse['errors'] = []

  console.log('[sync/push] Received batch:', {
    products: batches.products?.length ?? 0,
    customers: batches.customers?.length ?? 0,
    purchases: batches.purchases?.length ?? 0,
    sales: batches.sales?.length ?? 0,
    sale_items: batches.sale_items?.length ?? 0,
    collections: batches.collections?.length ?? 0,
    distributor_settings: batches.distributor_settings?.length ?? 0,
    damages: batches.damages?.length ?? 0,
    purchase_returns: batches.purchase_returns?.length ?? 0,
    sales_returns: batches.sales_returns?.length ?? 0,
  })

  for (const entityName of Object.keys(batches) as (keyof BatchPayload)[]) {
    const records = batches[entityName] ?? []
    if (records.length === 0) continue

    const model = MODEL_MAP[entityName]
    if (!model) {
      errors.push({
        entity: entityName,
        message: `Unknown entity type: ${entityName}`,
      })
      continue
    }

    // Server-side duplicate guard (purchases only). Collect the localIds
    // pushed in THIS batch first so multi-line invoices sharing one bill_no
    // never block each other — only PRE-EXISTING server rows can block.
    const batchLocalIds = new Set<string>(
      entityName === 'purchases'
        ? records.map((r: any) => String(toBigInt(r.id)))
        : []
    )

    const ids: (number | string)[] = []
    for (const rec of records) {
      try {
        if (entityName === 'purchases') {
          await assertNoServerDuplicatePurchase(rec, toBigInt(rec.id), batchLocalIds)
        }
        const id = await dynamicUpsert(rec, model, entityName as string)
        ids.push(id)
      } catch (e: any) {
        console.error(`[sync/push] FAILED to upsert ${entityName} id=${rec?.id}:`, {
          entity: entityName,
          localId: rec?.id,
          error: {
            message: e?.message,
            code: e?.code,
            meta: e?.meta,
            cause: e?.cause,
            stack: e?.stack?.split('\n').slice(0, 5).join('\n'),
          },
          record: JSON.stringify(rec).slice(0, 500),
        })

        errors.push({
          entity: entityName,
          id: rec?.id,
          message: e?.message ?? String(e),
        })
      }
    }
    results[entityName] = { count: ids.length, ids }

    if (ids.length > 0) {
      console.log(`[sync/push] ${entityName}: ${ids.length}/${records.length} synced OK`)
    }
    if (records.length - ids.length > 0) {
      console.error(`[sync/push] ${entityName}: ${records.length - ids.length} FAILED`)
    }
  }

  const totalErrors = errors.length
  const totalSynced = Object.values(results).reduce((s, r) => s + r.count, 0)
  console.log(`[sync/push] Done: ${totalSynced} synced, ${totalErrors} errors`)

  const responseBody = {
    success: totalErrors === 0,
    results,
    errors,
  } satisfies PushResponse

  return new NextResponse(JSON.stringify(responseBody, bigIntReplacer), {
    headers: { 'Content-Type': 'application/json' },
  })
}

// ----------------------------------------------------------------------------
// GET handler — health check
// ----------------------------------------------------------------------------

export async function GET() {
  const body = {
    ok: true,
    service: 'FMCG ERP Sync — Push Endpoint (DYNAMIC)',
    version: 9,
    strategy: 'dynamic upsert by localId — convention-based type coercion',
    entities: Object.keys(MODEL_MAP),
  }
  return new NextResponse(JSON.stringify(body, bigIntReplacer), {
    headers: { 'Content-Type': 'application/json' },
  })
}
