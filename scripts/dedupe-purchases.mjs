#!/usr/bin/env node
// ============================================================================
// dedupe-purchases.mjs — SAFE historical purchase-duplicate cleanup
// ----------------------------------------------------------------------------
// Detects and (only with explicit --apply) SOFT-DELETES duplicate purchase
// rows on the live Turso database (matri-final-v2). It is a STANDALONE
// maintenance script — it is NEVER wired into `git push`, `postinstall`,
// `next build`, or any page load, and it never runs automatically.
//
// WHY IT EXISTS
//   Batch 1-4 only guarded NEW inserts. Historical duplicates (e.g. the
//   15-Nov-2026 bill entered as both 'SD2026-2027/01' / 'S D Enterprise' and
//   'SD/2026-2027/01' / 'S D Enterprice') are still double-counted in
//   GST & Tax Reports and double-credited into stock. This script produces
//   a reviewable plan, then applies ONLY what you explicitly approved.
//
// USAGE
//   node scripts/dedupe-purchases.mjs                     # --dry-run (DEFAULT)
//   node scripts/dedupe-purchases.mjs --dry-run           # explicit dry run
//   node scripts/dedupe-purchases.mjs --apply --plan=dedupe-plans/dedupe-plan-<ts>.json
//                                                          # soft-delete the exact
//                                                          # reviewed row IDs
//
//   --dry-run (the default): 100% read-only. Exports the full plan to
//     dedupe-plans/dedupe-plan-<timestamp>.json (gitignored — see .gitignore).
//
//   --apply: requires --plan=<path to a reviewed dry-run JSON>. Soft-deletes
//     ONLY the exact row ids listed in that plan with action === 'SOFT_DELETE':
//       UPDATE purchases SET is_deleted = 1, synced_at = <now> WHERE id = ? AND is_deleted = 0
//     NEVER a hard DELETE, never any other table. The updated synced_at makes
//     the tombstone propagate to every device on the next pull (the pull route
//     fetches ALL rows, not a synced_at delta, so every device picks it up).
//
// MATCHING RULES (zero-data-loss posture)
//   Tier 1 (EXACT-LINE): date + normalizeBillNo(bill_no) + normalizePartyName
//     (supplier_name) + product_id + total_pcs + integer-cents total_amount.
//   Tier 2 (BILL-VARIANT SEQUENCE): date + normalizeBillNo(bill_no) +
//     product_id + total_pcs + integer-cents total_amount — supplier spelling
//     variants allowed when pairwise FUZZY-similar ('S D Enterprise' vs
//     'S D Enterprice'). total_pcs is in BOTH tiers so same-product lines with
//     different quantities are NEVER merged.
//   NEVER merges two rows whose product_id differs — legitimately same-price
//   different-SKU lines stay untouched.
//   gst_percent === 0 is NEVER a deletion trigger — it is only a KEEP
//   tie-breaker (prefer the copy that carries GST / mfg / expiry data).
//   Groups whose suppliers are NOT all pairwise-similar land in `reviewGroups`
//   (reported, never soft-deleted).
//
// KEEP RULE (deterministic, per group)
//   completeness score = (mfg_date present) + (expiry_date present) +
//   (gst_percent > 0); highest score wins; tie → lowest id (earliest row).
//
// STOCK / INVENTORY LEDGER IMPACT — MANDATORY POST-APPLY ORDER
//   This script deliberately does NOT touch stock columns. After --apply:
//     1. Apply the plan on Turso (this script).
//     2. Click "Sync Now" on ALL devices FIRST (pull downloads the tombstones;
//        pull is protected from overwriting rows with unsynced local edits).
//     3. Run "Reconcile Stock" (Inventory) on ONE device —
//        InventoryService.reconcileAllProductStock() deterministically
//        rebuilds stock from ACTIVE rows only:
//          purchased − sold − godownDamaged − purchaseReturned + salesReturned
//        so the double-counted quantity is removed EXACTLY ONCE — no
//        double-deduct, no inflation. It marks updated products
//        isSynced = false so the corrected stock is pushed back to Turso.
//     4. "Sync Now" again so the corrected product stock reaches every device.
//   Edge case: a product whose ENTIRE purchase history becomes tombstoned is
//   listed under needsStockReview in the plan — reconcile falls back to the
//   opening_stock_pcs field for such products, so verify those manually.
//
// ENV (identical to scripts/turso-schema-sync.mjs — loaded from .env then
// .env.local, latter overrides; the token is never printed):
//   DATABASE_URL=libsql://your-db.turso.io
//   TURSO_AUTH_TOKEN=eyJ...   (if required)
// ============================================================================

import { createClient } from '@libsql/client'
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const PROJECT_ROOT = join(__dirname, '..')
const PLAN_DIR = join(PROJECT_ROOT, 'dedupe-plans')

// ---------------------------------------------------------------------------
// Env loader — exact same loader as scripts/turso-schema-sync.mjs
// ---------------------------------------------------------------------------
function loadEnv() {
  const env = {}
  for (const file of ['.env', '.env.local']) {
    const path = join(PROJECT_ROOT, file)
    if (!existsSync(path)) continue
    const content = readFileSync(path, 'utf-8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.slice(0, eqIdx).trim()
      let val = trimmed.slice(eqIdx + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      env[key] = val
    }
  }
  return env
}

// ---------------------------------------------------------------------------
// Normalization — MUST mirror src/lib/utils/normalize.ts. Kept in sync by
// scripts/test-normalize.ts (cross-checks both implementations).
// ---------------------------------------------------------------------------
import {
  normalizeBillNo,
  normalizePartyName,
  similarPartyName,
  cents,
} from './lib/normalize.mjs'

// ---------------------------------------------------------------------------
// CLI args — only parsed/validated when the script is invoked directly
// (node scripts/dedupe-purchases.mjs). When imported by the test harness
// (scripts/test-dedupe-plan.mjs), everything below is inert and NO database
// connection is made.
// ---------------------------------------------------------------------------
const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const apply = args.includes('--apply')
const planArg = args.find((a) => a.startsWith('--plan='))
const planPath = planArg ? planArg.slice('--plan='.length) : null

if (isDirectRun) {
  if (dryRun && apply) {
    console.error('\n❌ Pick ONE mode: --dry-run OR --apply (not both).\n')
    process.exit(1)
  }
  if (apply && !planPath) {
    console.error('\n❌ --apply requires --plan=<path to a reviewed dry-run JSON>.')
    console.error('   Run a --dry-run first, review/edit the plan, then apply it:\n')
    console.error('   node scripts/dedupe-purchases.mjs --apply --plan=dedupe-plans/dedupe-plan-<ts>.json\n')
    process.exit(1)
  }

  // Opt-in escape hatch for TESTING ONLY (scripts/test-replica-db.mjs builds a
  // local replica and runs the real dry-run pipeline against it). The default
  // remains: refuse file: URLs so a misconfigured .env can never touch a
  // local/custom.db by accident.
  const allowLocalFile = args.includes('--allow-local-file')

  console.log('\n╔══════════════════════════════════════════════════════════════════════╗')
  console.log('║  Dedupe Purchases — safe historical duplicate cleanup (SOFT DELETE) ║')
  console.log('╚══════════════════════════════════════════════════════════════════════╝\n')
}

// ---------------------------------------------------------------------------
// Connect to Turso — exact same initialization as turso-schema-sync.mjs
// (only when run directly; the exported buildDedupePlan() is pure and
// database-free)
// ---------------------------------------------------------------------------
let client = null
let maskedUrl = ''

if (isDirectRun) {
  const env = loadEnv()
  // Shell env vars take precedence over .env files (standard dotenv
  // semantics) — lets tests point at a replica without editing .env.
  const url = process.env.DATABASE_URL || env.DATABASE_URL || env.TURSO_DATABASE_URL
  const authToken = process.env.TURSO_AUTH_TOKEN || env.TURSO_AUTH_TOKEN

  if (!url) {
    console.error('\n❌ ERROR: DATABASE_URL not found in .env / .env.local')
    console.error('   DATABASE_URL=libsql://your-db.turso.io')
    console.error('   TURSO_AUTH_TOKEN=eyJ... (if your DB requires auth)\n')
    process.exit(1)
  }
  const allowLocalFile = args.includes('--allow-local-file')
  if (!allowLocalFile &&
      !url.startsWith('libsql://') && !url.startsWith('http://') && !url.startsWith('https://')) {
    console.error(`\n❌ ERROR: DATABASE_URL is "${url.slice(0, 60)}..." — expected libsql:// (refusing to run against a local file).\n`)
    process.exit(1)
  }

  maskedUrl = url.replace(/:\/\/.*@/, '://***@')
  console.log(`  📡 Connecting to: ${maskedUrl}`)
  console.log(`  🔑 Auth token:   ${authToken ? '✓ present' : '— (none)'}`)
  console.log(`  🗂  Plans folder: ${PLAN_DIR}`)

  client = createClient({
    url,
    authToken: authToken || undefined,
    intMode: 'bigint',
  })
}

// ---------------------------------------------------------------------------
// DETECTION CORE — pure function over normalized row objects (no DB access).
// Exported so scripts/test-dedupe-plan.mjs can verify the exact grouping /
// KEEP / SOFT_DELETE / REVIEW logic against a replica of the production
// Dukes Nov-2026 duplicate data without touching any database.
// ---------------------------------------------------------------------------

export function buildDedupePlan(activeRows) {
  // ---- Grouping (supplier-agnostic Tier-2 key; partitions detect the tier) ----
  // Key: date | billNorm | product_id | total_pcs | cents(amount)
  // (total_pcs in BOTH tiers — different quantities are never merged.)
  const groups = new Map() // key → rows
  for (const r of activeRows) {
    const key = [
      r.date,
      normalizeBillNo(r.bill_no),
      String(r.product_id),
      String(Math.round(r.total_pcs * 100)),
      String(cents(r.total_amount)),
    ].join('|')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }

  const duplicateGroups = []   // auto-planned KEEP / SOFT_DELETE
  const reviewGroups = []      // reported only — NEVER auto soft-deleted

  for (const [key, rows] of groups) {
    if (rows.length < 2) continue

    // Partition by exact normalized supplier.
    const partitions = new Map() // supplierNorm → rows
    for (const r of rows) {
      const sn = normalizePartyName(r.supplier_name)
      if (!partitions.has(sn)) partitions.set(sn, [])
      partitions.get(sn).push(r)
    }

    // All suppliers pairwise similar?
    const supplierNorms = [...partitions.keys()]
    let allSimilar = true
    for (let i = 0; i < supplierNorms.length && allSimilar; i++) {
      for (let j = i + 1; j < supplierNorms.length; j++) {
        if (!similarPartyName(supplierNorms[i], supplierNorms[j])) {
          allSimilar = false
          break
        }
      }
    }

    const isBlankBill = !normalizeBillNo(rows[0].bill_no)
    const tier = isBlankBill
      ? 'TIER-1-CASH' // blank bill_no cash purchase repeats (supplier partitioned exactly)
      : (supplierNorms.length === 1 ? 'TIER-1-EXACT' : 'TIER-2-VARIANT')

    if (!allSimilar) {
      // Different suppliers share bill/date/product/qty/amount — cannot be
      // auto-merged. Report for human review only.
      reviewGroups.push({
        tier: 'REVIEW',
        key,
        reason: 'Same date/bill/product/qty/amount but suppliers are NOT similar — possible different vendors on the same bill number, or unrelated coincidence. Manual review required.',
        rows: rows.map((r) => toPlanRow(r, 'REVIEW')),
      })
      continue
    }

    // KEEP rule: completeness score (mfg, expiry, GST>0 — GST only ever a
    // tie-breaker, never a deletion trigger), tie → lowest id.
    const scored = rows.map((r) => ({ r, score: completenessScore(r) }))
      .sort((a, b) => (b.score - a.score) || (a.r.id - b.r.id))
    const keepRow = scored[0].r
    duplicateGroups.push({
      tier,
      key,
      reason: tier === 'TIER-1-EXACT'
        ? 'Exact duplicate purchase line (normalized bill + supplier + product + qty + amount).'
        : tier === 'TIER-2-VARIANT'
          ? 'Duplicate purchase line across bill-number / supplier spelling variants (fuzzy-similar supplier).'
          : 'Duplicate blank-bill cash purchase (supplier + date + product + qty + amount).',
      rows: rows.map((r) => toPlanRow(r, r.id === keepRow.id ? 'KEEP' : 'SOFT_DELETE')),
    })
  }

  // ---- Products whose entire active purchase history would be tombstoned ----
  const toSoftDeleteIds = new Set(
    duplicateGroups.flatMap((g) => g.rows.filter((r) => r.action === 'SOFT_DELETE').map((r) => r.id))
  )
  const needsStockReview = []
  const productIds = new Set(activeRows.map((r) => r.product_id))
  for (const pid of productIds) {
    const rowsForProduct = activeRows.filter((r) => r.product_id === pid)
    // Every active purchase row of this product is about to be tombstoned —
    // reconcileAllProductStock() then falls back to opening_stock_pcs for it,
    // so stock must be verified manually.
    if (rowsForProduct.length > 0 && rowsForProduct.every((r) => toSoftDeleteIds.has(r.id))) {
      needsStockReview.push({
        product_id: pid,
        product_sku: rowsForProduct[0].product_sku,
        product_name: rowsForProduct[0].product_name,
      })
    }
  }

  return { duplicateGroups, reviewGroups, needsStockReview }
}

// ---------------------------------------------------------------------------
// DRY-RUN — read-only duplicate detection
// ---------------------------------------------------------------------------
async function dryRunMode() {
  console.log('\n── Phase 1: Reading purchases from Turso (read-only) ────────────────\n')

  // Raw SQL uses EXACT Turso snake_case column names; is_deleted compared as 1/0.
  const result = await client.execute(
    `SELECT id, local_id, date, bill_no, supplier_name, product_id, product_sku,
            product_name, bag_qty, pcs_qty, total_pcs, gst_percent,
            taxable_amount, total_amount, mfg_date, expiry_date, is_deleted,
            created_at, synced_at
       FROM purchases
       ORDER BY id`
  )

  const allRows = result.rows.map((r) => ({
    id: Number(r.id),
    local_id: Number(r.local_id),
    date: String(r.date ?? '').slice(0, 10),
    bill_no: String(r.bill_no ?? ''),
    supplier_name: String(r.supplier_name ?? ''),
    product_id: Number(r.product_id),
    product_sku: String(r.product_sku ?? ''),
    product_name: String(r.product_name ?? ''),
    total_pcs: Number(r.total_pcs ?? 0),
    gst_percent: Number(r.gst_percent ?? 0),
    total_amount: Number(r.total_amount ?? 0),
    mfg_date: r.mfg_date == null ? '' : String(r.mfg_date).slice(0, 10),
    expiry_date: r.expiry_date == null ? '' : String(r.expiry_date).slice(0, 10),
    is_deleted: Number(r.is_deleted ?? 0) === 1,
  }))

  const activeRows = allRows.filter((r) => !r.is_deleted)
  const alreadyDeleted = allRows.length - activeRows.length
  console.log(`  📋 ${allRows.length} purchase rows total (${activeRows.length} active, ${alreadyDeleted} already soft-deleted)\n`)

  const { duplicateGroups, reviewGroups, needsStockReview } = buildDedupePlan(activeRows)

  // ---- Summary + plan JSON ----
  const rowsToSoftDelete = duplicateGroups.reduce((s, g) => s + g.rows.filter((r) => r.action === 'SOFT_DELETE').length, 0)
  const rowsToKeep = duplicateGroups.reduce((s, g) => s + g.rows.filter((r) => r.action === 'KEEP').length, 0)

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const plan = {
    _meta: {
      generated_at: new Date().toISOString(),
      mode: 'dry-run',
      database: maskedUrl,
      script: 'scripts/dedupe-purchases.mjs',
      note: 'Review this plan, then apply it with: node scripts/dedupe-purchases.mjs --apply --plan=<this file>. Only rows with action=SOFT_DELETE will be soft-deleted (is_deleted=1). NEVER edit ids — edit only by removing rows/groups you do NOT want soft-deleted.',
    },
    totals: {
      rowsTotal: allRows.length,
      rowsActive: activeRows.length,
      rowsAlreadySoftDeleted: alreadyDeleted,
      duplicateGroups: duplicateGroups.length,
      reviewGroups: reviewGroups.length,
      rowsToKeep,
      rowsToSoftDelete,
    },
    duplicateGroups,
    reviewGroups,
    needsStockReview,
    postApplyOrder: [
      '1. Apply this plan on Turso (node scripts/dedupe-purchases.mjs --apply --plan=<this file>).',
      '2. Click "Sync Now" on ALL devices (pull downloads the is_deleted=1 tombstones; pull fetches ALL rows so every device picks them up).',
      '3. Run "Reconcile Stock" on ONE device only — deterministic rebuild from ACTIVE rows (purchases − sales − damages − purchase_returns + sales_returns); the double-counted stock is removed exactly once.',
      '4. Click "Sync Now" again so the corrected product stock (isSynced=false → pushed) reaches every device.',
    ],
  }

  mkdirSync(PLAN_DIR, { recursive: true })
  const planFile = join(PLAN_DIR, `dedupe-plan-${timestamp}.json`)
  writeFileSync(planFile, JSON.stringify(plan, null, 2))

  // ---- Console report ----
  console.log('── Phase 2: Duplicate groups detected ───────────────────────────────\n')
  if (duplicateGroups.length === 0 && reviewGroups.length === 0) {
    console.log('  ✨ No duplicate purchase groups detected. Nothing to clean.\n')
  }
  for (const g of duplicateGroups) {
    console.log(`  ${g.tier} — ${g.key}`)
    for (const r of g.rows) {
      console.log(
        `    ${r.action === 'KEEP' ? '✔ KEEP        ' : r.action === 'SOFT_DELETE' ? '✂ SOFT_DELETE' : '? REVIEW      '} ` +
        `id=${r.id} local_id=${r.local_id} ${r.date} bill="${r.bill_no}" supplier="${r.supplier_name}" ` +
        `${r.product_sku} qty=${r.qty} amount=${r.amount.toFixed(2)}`
      )
    }
  }
  if (reviewGroups.length > 0) {
    console.log('\n  ⚠  REVIEW-ONLY groups (suppliers NOT similar — NOT auto soft-deleted):')
    for (const g of reviewGroups) {
      console.log(`    ${g.key}`)
      for (const r of g.rows) {
        console.log(
          `    ? REVIEW       id=${r.id} local_id=${r.local_id} ${r.date} bill="${r.bill_no}" supplier="${r.supplier_name}" ` +
          `${r.product_sku} qty=${r.qty} amount=${r.amount.toFixed(2)}`
        )
      }
    }
  }
  if (needsStockReview.length > 0) {
    console.log('\n  ⚠  Products whose ENTIRE purchase history would be tombstoned (verify stock manually):')
    for (const p of needsStockReview) {
      console.log(`    product_id=${p.product_id} sku=${p.product_sku} "${p.product_name}"`)
    }
  }
  console.log(`\n── Summary ────────────────────────────────────────────────────────────`)
  console.log(`  Duplicate groups : ${duplicateGroups.length}`)
  console.log(`  Rows to KEEP     : ${rowsToKeep}`)
  console.log(`  Rows to soft-del : ${rowsToSoftDelete}`)
  console.log(`  Review groups    : ${reviewGroups.length} (no changes proposed)`)
  console.log(`\n  📄 Plan written to: ${planFile}`)
  console.log('     Review it, then apply with:')
  console.log(`     node scripts/dedupe-purchases.mjs --apply --plan=${planFile}\n`)
}

function toPlanRow(r, action) {
  return {
    id: r.id,
    local_id: r.local_id,
    date: r.date,
    bill_no: r.bill_no,
    supplier_name: r.supplier_name,
    product_id: r.product_id,
    product_sku: r.product_sku,
    product_name: r.product_name,
    qty: r.total_pcs,
    amount: r.total_amount,
    gst_percent: r.gst_percent,
    mfg_date: r.mfg_date,
    expiry_date: r.expiry_date,
    score: completenessScore(r),
    action,
  }
}

// gst_percent > 0 is ONLY a tie-breaker here — NEVER a deletion trigger.
function completenessScore(r) {
  return (r.mfg_date ? 1 : 0) + (r.expiry_date ? 1 : 0) + (r.gst_percent > 0 ? 1 : 0)
}

// ---------------------------------------------------------------------------
// APPLY — soft-delete ONLY the reviewed row ids from the plan (never hard delete)
// ---------------------------------------------------------------------------
async function applyMode() {
  console.log(`\n── Phase 1: Loading reviewed plan: ${planPath} ──────────────────────\n`)
  if (!existsSync(planPath)) {
    console.error(`❌ Plan file not found: ${planPath}\n`)
    process.exit(1)
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf-8'))
  if (!plan || !Array.isArray(plan.duplicateGroups)) {
    console.error('❌ Invalid plan file (missing duplicateGroups array).\n')
    process.exit(1)
  }

  const targets = plan.duplicateGroups
    .flatMap((g) => g.rows)
    .filter((r) => r.action === 'SOFT_DELETE' && Number.isFinite(Number(r.id)))

  if (targets.length === 0) {
    console.log('  Plan contains no SOFT_DELETE rows. Nothing to do.\n')
    process.exit(0)
  }

  console.log(`  Plan contains ${targets.length} row(s) to soft-delete (is_deleted = 1, never hard delete).`)
  console.log('  Skipping rows already soft-deleted on the server.\n')

  const nowIso = new Date().toISOString()
  let applied = 0
  let skippedAlreadyDeleted = 0
  let skippedMissing = 0
  const appliedIds = []

  for (const t of targets) {
    // Raw Turso SQL with EXACT snake_case column names; is_deleted as 1/0 ints.
    const res = await client.execute({
      sql: 'UPDATE purchases SET is_deleted = 1, synced_at = ? WHERE id = ? AND is_deleted = 0',
      args: [nowIso, Number(t.id)],
    })
    if (Number(res.rowsAffected) === 1) {
      applied++
      appliedIds.push(Number(t.id))
    } else {
      // Either already soft-deleted (is_deleted=0 guard failed) or the id
      // no longer exists. Distinguish with a read-only probe.
      const probe = await client.execute({
        sql: 'SELECT is_deleted FROM purchases WHERE id = ?',
        args: [Number(t.id)],
      })
      if (probe.rows.length === 0) skippedMissing++
      else skippedAlreadyDeleted++
    }
  }

  // ---- Apply log ----
  mkdirSync(PLAN_DIR, { recursive: true })
  const logFile = join(PLAN_DIR, `apply-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeFileSync(logFile, JSON.stringify({
    _meta: {
      applied_at: new Date().toISOString(),
      plan_file: planPath,
      database: maskedUrl,
      synced_at_written: nowIso,
    },
    applied,
    skippedAlreadyDeleted,
    skippedMissing,
    appliedIds,
  }, null, 2))

  console.log('\n── Apply complete ─────────────────────────────────────────────────────')
  console.log(`  ✅ Soft-deleted (is_deleted=1, synced_at=${nowIso}): ${applied}`)
  if (skippedAlreadyDeleted) console.log(`  ↩ Already soft-deleted (skipped):            ${skippedAlreadyDeleted}`)
  if (skippedMissing) console.log(`  ⚠ No such row id on server (skipped):        ${skippedMissing}`)
  console.log(`  📄 Apply log: ${logFile}`)
  console.log('\n  NEXT STEPS (mandatory order):')
  console.log('    1. "Sync Now" on ALL devices (pull the tombstones).')
  console.log('    2. "Reconcile Stock" on ONE device (deterministic rebuild from active rows).')
  console.log('    3. "Sync Now" again (push corrected product stock to Turso + all devices).')
  console.log('    4. Verify GST & Tax Reports — the month should now show single bills only.\n')
}

// ---------------------------------------------------------------------------
// main — runs ONLY when the script is invoked directly.
// ---------------------------------------------------------------------------
if (isDirectRun) {
  try {
    if (apply) {
      await applyMode()
    } else {
      // --dry-run is the DEFAULT (no flag needed).
      await dryRunMode()
    }
    process.exit(0)
  } catch (e) {
    console.error('\n❌ dedupe-purchases failed:', e?.message ?? e)
    process.exit(1)
  }
}
