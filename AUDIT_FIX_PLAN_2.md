# AUDIT_FIX_PLAN_2.md

> **Scope:** Audit and implementation planning only. No existing `.ts`, `.tsx`, `.js`, or `prisma/schema.prisma` source file is modified by this document.
>
> **Inputs:** Only files already loaded in the chat are used. No additional files are requested.
>
> **Baseline:** `AUDIT_FIX_PLAN.md`, the Phase 1/2 changes visible in `src/lib/utils/format.ts`, the `P0-03` opening-stock guard in `ProductService.update()`, and the business-`date` fallback in `src/app/api/sync/push/route.ts`.
>
> **Approval gate:** Do not implement a batch until it is explicitly approved. Add the files in that batch to the chat before editing, take a backup/export before schema or stock-data migration, and run the batch's regression checks before proceeding.

## Executive Summary

### What Phase 1 and Phase 2 already established

The following work is present in the loaded source and must not be duplicated as new fixes:

1. **Central calculation helpers in `src/lib/utils/format.ts`**
   - `decimal.js` is configured for `ROUND_HALF_UP`.
   - `round2()`, `calcDecimalLine()`, `toBaseGrams()`, `formatGramsToKgGm()`, and `calcGramAmount()` exist.
   - The intended direction is integer base quantities for packaged goods and integer Gram-based handling for loose weight products.

2. **Business-date fixes**
   - `todayISO()` uses local calendar components rather than UTC `toISOString().slice(0, 10)`.
   - `formatDate()` parses `YYYY-MM-DD` as a local calendar date.
   - `normalizeDateKey()` and `sortByDateDesc()` provide the shared date-sorting approach.

3. **Decimal-based stock primitives in `src/lib/services/repository.ts`**
   - `decAdd()` and `decSub()` are used by several sale, purchase, damage, and return stock paths.
   - Signed stock is retained instead of universally clamping negative inventory to zero.
   - Loose-product normalization forces `conversion_factor = 1` and `outer_unit = base_unit` in the service layer.

4. **Opening-stock protection**
   - `ProductService.update()` attempts to preserve `opening_stock_pcs` unless the caller explicitly supplies that key.
   - Inventory Quick Edit is the intended explicit stock-adjustment path.
   - A caller bypass remains and is documented as `P0-2-04`; the existing guard itself should not be reimplemented.

5. **Billing and purchase improvements**
   - `SalesBill.tsx` and `PurchaseEntry.tsx` already use `Decimal` for substantial parts of line and header calculations.
   - `SalesBill.tsx` supports custom/unlisted items, UPI, discounts, amount received, loose-product billing units, and edit-mode `originalItemQtys` stock-cap correction.
   - Sale items are soft-deleted during sale edit rather than always being physically removed.

6. **Sync improvements**
   - `src/app/api/sync/push/route.ts` has dynamic upsert mapping, snake_case-to-camelCase conversion, strict Boolean coercion, key renames, entity-specific overrides, and the non-null business-`date` fallback.
   - `src/app/api/sync/pull/route.ts` has defensive coercion and raw-SQL recovery paths.
   - `sales_returns` is present in the loaded Dexie, push, pull, and pending-count entity maps. Its absence must not be incorrectly reported.

7. **Previously repaired UI/runtime areas**
   - `CustomerMaster.tsx` now checks the raw `route` field for auto-fill and shows a preview.
   - `CommandPalette.tsx` filters the full customer/product arrays before applying the display slice.
   - `GodownPickList.tsx` renders excluded invoices so they can be re-included.
   - `RecycleBin.tsx` uses effects with loading, error, and retry states rather than an async state initializer.
   - `printUtils.ts` escapes invoice interpolation and has an idempotent iframe cleanup guard.
   - `SalesBill.tsx`'s on-screen `PrintableInvoice` includes a discount row.

### What remains

The remaining risk is concentrated in eight areas:

1. **A confirmed sale-item data-loss path in `sync/push`.**
   - Pushing a sale header deletes all server sale items for that sale, while the sale-item batch normally contains only pending items.

2. **Sale lifecycle stock corruption.**
   - `SaleService.update()`, `remove()`, and `restore()` still process historical tombstoned item generations.
   - Automatic deduplication can delete legitimate same-product lines.

3. **Incomplete calculation migration.**
   - Returns, collection allocation, legacy sale edit, reports, damage valuation, and several services still use native arithmetic for financial values.
   - `decimal.js` helpers exist, but not every consumer uses them.

4. **Loose Kg/Gm quantities still become fractional Kg in important paths.**
   - `SalesBill.tsx` converts Gm to fractional Kg instead of consistently using integer Grams.
   - `Inventory.tsx` display formatting assumes loose stock is Kg.
   - Helper edge cases remain for negative quantities, unit aliases, and non-finite input.

5. **Sync is not yet durable across failures and devices.**
   - No revision-aware acknowledgement, general deletion tombstone/outbox, collision-safe cross-device identity, or stock-movement model is visible.
   - Push and pull can overlap, and a partial/empty pull can incorrectly initialize a device.

6. **Stock and party-ledger edge cases remain.**
   - Opening-stock protection can be bypassed by `ProductMaster.tsx`.
   - Inventory reconciliation can erase genuine opening stock.
   - Credit-sale `paid_amount` is ignored by dues calculations.
   - FIFO ordering and bill-linked damage aggregation can produce incorrect outstanding balances.
   - Return/payment/damage deletion paths are not consistently propagated.

7. **Runtime and print correctness gaps remain.**
   - Global keyboard handlers capture stale form state.
   - Save handlers lack synchronous duplicate-submit locks.
   - Live POS print state is cleared before the print modal can open.
   - Direct print/PDF paths can omit discounts and use the wrong walk-in party name.

8. **Reports need explicit accounting semantics.**
   - GST screens are not filing-ready GSTR datasets.
   - Historical profit, company attribution, and return-profit values can be recalculated from current master data.
   - Some report reducers still use native floating-point summation.

### Release position

Do not treat the current sync and sale-lifecycle paths as production-safe until the P0 items are closed. In particular:

- Back up local and server data before further sync testing.
- Treat `P0-2-01` as an emergency data-loss fix.
- Do not run automatic deduplication or automatic stock reconciliation on production data.
- Do not implement the proposed schema/identity migration without an export, a tested rollback path, and an approved migration window.

---

## Prioritized Findings

## P0 — Critical Calculation, Stock, Ledger, and Sync Defects

### P0-2-01 — Pushing a sale header can delete all of its server-side sale items

**Location:** `src/app/api/sync/push/route.ts` — `dynamicUpsert()`, the `if (model === db.sale)` special case.

**Root cause:** Before every sale-header upsert, the route executes `db.saleItem.deleteMany({ where: { saleLocalId: localId } })`. The subsequent `sale_items` batch normally contains only records that were pending locally, not every active item already synced for that sale.

A sale-header-only edit can therefore follow this sequence:

1. Delete all existing server items for the sale.
2. Upsert the changed sale header.
3. Upsert zero or only the newly pending sale items.
4. Leave the server with an invoice that has missing lines.

A later pull can then overwrite a healthy local device with that incomplete invoice.

**Exact fix specification:**

1. Remove the unconditional `deleteMany()` from the generic sale-upsert path.
2. Upsert each sale item independently using its own stable identity.
3. If an authoritative sale-replacement operation is genuinely required, pass the complete active item set and a sale revision in one explicit request.
4. Within one server transaction:
   - Verify the expected sale revision.
   - Upsert the complete active item generation.
   - Tombstone server item rows absent from that authoritative generation.
   - Never delete rows merely because they were not present in a partial pending batch.
5. Make the operation idempotent so retrying the same request does not duplicate lines.
6. Keep tombstoned item generations for audit but exclude them from active invoice reconstruction.

**Acceptance tests:**

- A server sale has three synced items. Push only a changed customer name on the sale header. All three items must remain.
- Push a sale edit containing two active items and one tombstone. Only the two active items may appear on the reconstructed invoice.
- Retry the same request and verify that no item is duplicated or lost.
- Pull the result into a fresh Dexie database and compare invoice lines exactly.

---

### P0-2-02 — Sale edit, delete, and restore process historical tombstoned items

**Location:** `src/lib/services/repository.ts` — `SaleService.update()`, `remove()`, and `restore()`.

**Root cause:** These methods read all `sale_items` for a sale without filtering out rows already marked `is_deleted`.

Consequences:

- A second edit restores stock for both the current active generation and earlier tombstoned generations.
- Deleting a sale restores stock for all historical versions.
- Restoring a sale decrements stock for all historical versions and revives all old items.
- Repeated edit/delete/restore operations become non-idempotent and can inflate or deflate stock.

**Exact fix specification:**

1. For ordinary stock and cascade operations, load only `is_deleted !== true` items.
2. Introduce item-generation metadata or a `deleted_with_sale`/cascade-batch identifier.
3. On edit:
   - Reverse only the currently active generation.
   - Tombstone that generation with the edit generation ID.
   - Insert the new active generation.
4. On sale delete:
   - Reverse only active items.
   - Tombstone them with a sale-deletion batch ID.
5. On sale restore:
   - Revive only items tombstoned by that sale deletion.
   - Never revive items tombstoned by earlier edits.
6. Make repeated delete and restore requests no-ops after the first successful transition.
7. Preserve custom/unlisted lines with `product_id = null`; only stock mutations are skipped for them.

**Acceptance tests:**

- Edit one sale through quantities `10 → 12 → 8 Pcs`; stock must change by the exact sequential deltas.
- Delete and restore the same sale twice; stock and active item IDs must remain stable.
- Confirm that an edited-away line never reappears after sale restore.
- Include two legitimate lines for the same product at different rates and one custom item.

---

### P0-2-03 — Automatic deduplication can delete legitimate invoice lines

**Locations:**

- `src/lib/services/repository.ts` — `SaleService.deduplicateSaleItems()`
- `src/app/page.tsx` — boot-time invocation
- `src/components/erp/modules/SalesLedger.tsx` — “Clean Duplicate Bill Items” action and confirmation copy

**Root cause:** Active rows are grouped by `sale_id + product_id`; all but the highest local ID are treated as ghosts regardless of quantity, rate, GST, or business intent. The dialog says legitimate multi-batch lines are untouched, but the implementation can remove them. The boot-time invocation makes the operation destructive without user review.

**Exact fix specification:**

1. Remove automatic deduplication from application boot.
2. Replace it with a non-destructive dry-run report.
3. Use verified edit-generation metadata as the preferred cleanup mechanism.
4. Until that metadata exists, limit cleanup to an explicitly approved exact-duplicate rule covering product, quantity, rate, GST, taxable amount, and line total.
5. Exclude custom/unlisted lines from automatic product-based deduplication.
6. Require a backup and explicit confirmation before applying cleanup.
7. Recalculate invoice totals only after validated cleanup and show the before/after line sets.

**Acceptance tests:**

- Two lines for the same product with different rates must both survive.
- Two intentional lines with the same product and rate must not be silently deleted unless the user approves the exact-duplicate report.
- A real tombstone duplicate from the old edit bug must be identifiable by generation metadata.
- Application boot must perform no destructive cleanup.

---

### P0-2-04 — Product Master edits can bypass the opening-stock lock

**Locations:**

- `src/components/erp/modules/ProductMaster.tsx` — `save()`, `openEdit()`, and the payload passed to `ProductService.update()`
- `src/lib/services/repository.ts` — `ProductService.update()`

**Root cause:** `ProductService.update()` protects stock only when the `opening_stock_pcs` key is absent. `ProductMaster.save()` always includes `opening_stock_pcs` in its payload, including name/rate/GST edits. The service therefore interprets a normal master edit as an explicit stock adjustment and can overwrite newer live stock with a stale form value.

**Exact fix specification:**

1. On product edit, omit `opening_stock_pcs` unless the user intentionally uses a dedicated stock-adjustment control.
2. Keep initial stock entry available for product creation, where it is part of the opening master record.
3. In `ProductService.update()`, use an explicit command or method for stock adjustment rather than relying only on key presence.
4. Require the caller to provide the expected current stock for optimistic concurrency when adjusting stock.
5. Keep Inventory Quick Edit as the explicit adjustment path and route it through the same command.
6. Record an adjustment reason/reference where the data model permits.

**Acceptance tests:**

- Open a product edit form, allow a sale to change stock in another tab, then save only the product name. The newer stock must not be overwritten.
- A stale stock-adjustment request must fail with a conflict instead of silently replacing the balance.
- Product creation with intentional opening stock must continue to work.

---

### P0-2-05 — Native floating-point calculations remain in financial consumers

**Locations and representative functions:**

- `src/components/erp/modules/StockReturns.tsx`
  - `PurchaseReturnTab` taxable/CGST/SGST/total calculations.
  - `SalesReturnTab.returnTotals` and per-line return calculations.
- `src/components/erp/modules/SaleEditDialog.tsx`
  - `computedItems`, `totals`, rate validation, and profit calculations.
- `src/components/erp/modules/Collections.tsx`
  - `allocatedTotal`, `unallocated`, `autoAllocateFifo()`, and allocation totals.
- `src/lib/services/repository.ts`
  - `computePurchaseRatePerPiece()`, `computeSellingRatePerOuterUnit()`, `getProfitPerPiece()`, damage valuation, damage totals, and bill-due aggregation.
- `src/components/erp/modules/GstReports.tsx`
- `src/components/erp/modules/ProductWiseSales.tsx`
- `src/components/erp/modules/RouteSheet.tsx`
- `src/components/erp/modules/BrandWiseDamageClaim.tsx`
- `src/components/erp/modules/MonthlyBillSummary.tsx`
- `src/components/erp/PrintableDSR.tsx`
- `src/app/api/analytics/company/route.ts`

**Root cause:** Native `*`, `/`, `+`, `-`, `Math.round()`, and `.toFixed()` are still used as calculation steps. `.toFixed()` returns a string and is not a rounding boundary. Summing unrounded native floats can create paise drift in GST, profit, outstanding balances, and report totals.

**Exact fix specification:**

1. Use `Decimal` or the shared helpers for every financial calculation and aggregation.
2. Use `calcDecimalLine()` for taxable, GST, line total, and discount-aware line calculations.
3. Use Decimal division for per-piece and per-outer rate conversion. Do not prematurely round a unit rate to two decimals when four or more decimals are required for valuation.
4. Round currency at the approved line/header boundaries using `ROUND_HALF_UP`.
5. Use `.toFixed()` only after calculations are complete, for display/CSV output.
6. Build report totals from the same rounded line results used by invoices and returns.
7. Keep integer base-unit quantity arithmetic separate from rate/currency arithmetic.
8. Run old and new engines in shadow mode before changing saved-data behaviour.

**Acceptance tests:**

- Multi-line invoices with odd-paise GST and rates that do not divide cleanly.
- Purchase, sales, purchase-return, sales-return, damage-claim, collection, and report fixtures must reconcile to the same Decimal-based values.
- `0.1 + 0.2` style accumulator cases must not produce visible or persisted `0.30000000000000004` differences.
- CSV and print values must equal on-screen and saved values.

---

### P0-2-06 — Loose-product paths still use fractional Kg and inconsistent unit conversion

**Locations:**

- `src/components/erp/modules/SalesBill.tsx`
  - `toBaseUnit()`, `toDisplayUnit()`, `updateBillingUnit()`, `computedItems`, and edit-mode hydration.
- `src/components/erp/modules/PurchaseEntry.tsx`
  - Loose quantity handling in `computedItems` and `computeEditTotals()`.
- `src/components/erp/modules/Inventory.tsx`
  - `fmtStock()` assumes loose quantities are Kg.
- `src/lib/utils/format.ts`
  - `toBaseGrams()`, `formatGramsToKgGm()`, and `calcGramAmount()`.
- `src/components/erp/modules/ProductMaster.tsx`
  - Loose unit metadata and rate labels.

**Root cause:** Gm input is converted to fractional Kg and stored/computed in that form. This conflicts with the integer-Gram design and can produce binary fractions. Inventory display also converts every loose value as Kg even when the product's base unit is Gm. `toBaseGrams()` recognizes only the exact `'Kg'` string, and `formatGramsToKgGm()` does not format negative values symmetrically.

**Exact fix specification:**

1. Define one canonical representation for loose quantities: integer base Grams.
2. Normalize unit aliases from product metadata before conversion; reject unknown units.
3. Convert user-entered Kg/Gm once at the input boundary using Decimal.
4. Persist quantity snapshots in that canonical unit. For existing fractional-Kg data, perform a one-time, backed-up migration with a marker so conversion never runs twice.
5. Use `calcGramAmount(kgRate, grams)` or `calcDecimalLine({ isGramUnit: true })` for rate calculations instead of persisting fractional-Kg quantities.
6. Display canonical Grams through `formatGramsToKgGm()`, including correct sign handling for negative quantities.
7. For packaged products, continue using integer base Pcs: `outerQty × conversion_factor + chain × approvedChainFactor + loosePcs`.
8. The product's configured `conversion_factor` remains authoritative. Constants such as `144`, `12`, or `10` may be presets/fallbacks only.
9. Use historical quantity snapshots when returning/reporting old transactions; do not recalculate them from a changed current conversion factor.

**Acceptance tests:**

- `0.25 Kg → 250 Gm`, `500 Gm → 0.5 Kg` for rate calculation, and `2 Kg 500 Gm` display.
- `1000 Gm` and `1 Kg` must produce the same financial amount.
- `-1500 Gm` must format as a negative `1 Kg 500 Gm`, not a mixed-sign value.
- Fractional-Gram input must follow an explicit reject/round policy.
- Inventory, POS, purchase, return, and damage screens must agree on quantity and value.

---

### P0-2-07 — Discount-aware profit and report totals are not reconciled

**Locations:**

- `src/components/erp/modules/SalesBill.tsx` — `totals`
- `src/lib/services/repository.ts` — `SaleService.create()`, `update()`, `recalculateProfitsFromProductRates()`
- `src/lib/utils/format.ts` — `calcDecimalLine()`
- `src/components/erp/modules/GstReports.tsx`
- `src/components/erp/modules/ProductWiseSales.tsx`
- `src/components/erp/modules/SalesLedger.tsx`
- `src/lib/print/printUtils.ts`

**Root cause:** Item profit is calculated before the invoice-level discount, while `total_amount` is after discount. Company-filtered reports often use undiscounted item totals. `calcDecimalLine()` clamps a line discount and does not expose an explicitly rounded discount value suitable for strict reconciliation. Direct print/thermal layouts omit the discount.

**Exact fix specification:**

1. Validate and round the discount once, then use that same value in the calculation result.
2. Reject excessive discounts unless an approved credit-note workflow is being used; do not silently hide them by clamping.
3. Allocate invoice-level discounts deterministically across eligible lines using integer paise/Decimal minor units and a largest-remainder method.
4. Preserve the approved GST semantics; do not change historical tax treatment while correcting arithmetic.
5. Derive net revenue and profit from allocated line values and historical purchase-cost snapshots.
6. Make company-filtered reports use allocated line values.
7. Ensure whole-invoice and company-filtered totals have an explicit reconciliation.
8. Render a conditional discount row in direct-print, PDF, and thermal layouts.
9. Ensure returns/credit notes reverse the original allocated values rather than current master rates.

**Acceptance tests:**

- `subtotal + GST − discount = grand total` on screen, in saved data, in CSV, and in print.
- A `0.01` discount across many lines must allocate without losing or duplicating a paisa.
- Multi-company invoices must reconcile between whole-invoice and company-filtered views.
- Editing, returning, and reprinting a discounted invoice must preserve the same values.

---

### P0-2-08 — Push validation does not safely handle all required Prisma fields

**Locations:**

- `src/app/api/sync/push/route.ts` — `dynamicUpsert()`, `toBigInt()`, `toNum()`, `toDate()`, business-date and String fallback branches.
- `prisma/schema.prisma`
- `src/app/api/sync/pull/route.ts` — `toNum()`, `bigIntReplacer()`, and pull mapping.

**Root cause:** The business-`date` fallback addresses one field, but other required fields can still reach Prisma as `null`, `undefined`, invalid values, or semantically invalid empty strings. Several current fallbacks also convert bad input into apparently valid data:

- Missing/invalid `rec.id` becomes `localId = 0`.
- `NaN` numeric input becomes `0` through `toNum()`.
- Required strings become `''`, which Prisma may store but business logic cannot safely use.
- Non-empty malformed business dates are sliced rather than validated.
- Invalid/null `syncedAt` can become the current time through `toDate()`.
- `discountAmount: null` can reach a required Prisma column.
- `billAllocations` is a String column; an object/array can be stringified incorrectly.
- `restock: null` becomes `false`, silently changing return stock behaviour.
- Pull converts 64-bit IDs/counts to `Number` in places where precision can be lost.

**Exact fix specification:**

1. Validate the complete payload before the first Prisma write.
2. Reject missing, malformed, fractional, or out-of-range local IDs. Never use zero as an implicit replacement ID.
3. Use field-specific required-string rules. Reject empty identifiers such as invoice number, SKU, customer code, product name, supplier name, and return number.
4. Accept only finite numbers or validated decimal strings. Reject `NaN`, `Infinity`, and unparseable values rather than converting them to zero.
5. Validate actual `YYYY-MM-DD` calendar dates. Keep the existing non-null `date` fallback only for genuinely absent metadata.
6. Validate `createdAt` independently. Preserve valid audit timestamps; use a documented server fallback only when metadata is genuinely absent.
7. Treat optional `syncedAt` as nullable. Do not turn null or malformed values into the current time.
8. Omit defaultable fields when absent so Prisma defaults can apply; reject explicit null for a non-null column.
9. Validate `billAllocations`:
   - Null/absent remains null.
   - Existing strings must parse as valid JSON before storage.
   - Arrays, if accepted by the API contract, must be validated and passed through `JSON.stringify()` exactly once.
10. Validate `restock`, `isLoose`, and `isDeleted` as actual booleans.
11. Return field-level errors with entity, batch index, local ID, field, and reason. Define and test partial-versus-transactional batch behaviour.
12. Use checked BigInt handling for pull and analytics. Keep unsafe integers as strings or reject them; never silently round them.

**Acceptance tests:** Submit every required field as `null`, `undefined`, `""`, `NaN`, an invalid date, and a wrong-type value. Verify controlled field-level errors, no unhandled Prisma exception, and no unintended mutation.

---

### P0-2-09 — Deletes and device-local identities do not synchronize safely

**Locations:**

- `src/lib/services/repository.ts`
  - `hardDelete()` methods.
  - `CollectionService.remove()`, `DamageService.remove()`, `PurchaseReturnService.remove()`, `SalesReturnService.remove()`.
- `src/lib/services/sync.ts`
- `src/lib/db/dexie.ts`
- `prisma/schema.prisma`
- `src/app/api/sync/push/route.ts`
- `src/app/api/sync/pull/route.ts`

**Root cause:** Several entities are physically deleted locally without an outbox or tombstone, so the server never learns about the deletion. Pull is upsert-oriented and can resurrect those rows. Some delete methods also schedule only another entity.

Separately, Dexie auto-increment IDs are used as server `localId` values and document numbers are generated independently on each device. Two devices can therefore collide even when their business records are unrelated.

**Exact fix specification:**

1. Add a UUID `sync_id` per business row for server idempotency.
2. Retain Dexie auto-increment IDs as device-local implementation details.
3. Add a local outbox with operation ID, entity, `sync_id`, revision, operation type, and payload hash.
4. Add server deletion tombstones. Apply pulled tombstones only when safe for the local revision.
5. Prefer soft deletion for financial entities. For models without `isDeleted`, add an explicit deletion strategy rather than relying on physical delete.
6. Schedule the deleted entity itself, not only related products or sales.
7. Allocate document numbers using device prefixes, server sequences, financial-year scopes, or another atomic collision-safe strategy.
8. Reserve tombstoned display codes during serial renumbering.
9. Provide a backward-compatible mapping for existing `localId` values.

**Acceptance tests:**

- Delete a collection, damage, purchase return, and sales return offline; reconnect and verify it does not return on the next pull.
- Create the first product/customer/invoice on two offline devices and verify no server identity collision.
- Migrate an existing database and verify every relationship and document number remains valid.

---

### P0-2-10 — Sync acknowledgement and absolute stock balances lose concurrent changes

**Locations:**

- `src/lib/services/sync.ts` — `syncAllPending()`, `markSynced()`, `pullFromServer()`
- `src/lib/services/repository.ts` — all `opening_stock_pcs` mutations
- `prisma/schema.prisma` — `Product.openingStockPcs`

**Root cause:** A batch is uploaded and all returned IDs are marked `isSynced = true` without checking whether the local row changed while the request was in flight. A newer local edit can be incorrectly acknowledged and later overwritten by pull.

Stock is also stored as an absolute balance. Two offline devices can sell the same product and push different balances; last-write-wins discards one device's stock movement.

**Exact fix specification:**

1. Track a local revision/outbox operation for each row.
2. Acknowledge only the exact revision that was uploaded.
3. If the row changed during upload, leave the newer revision pending.
4. Add idempotent stock-movement records for sales, purchases, damages, returns, and manual adjustments.
5. Derive balances from movements transactionally instead of synchronizing an absolute last-writer value.
6. Retain stock reconciliation as a diagnostic/reporting tool, not as the synchronization mechanism.
7. Define conflict behaviour for a sale or return that references a product changed on another device.

**Acceptance tests:**

- Edit a record while its push request is deliberately delayed. The newer edit must remain pending.
- Two offline devices sell different quantities of the same product. Both movements must survive and converge to the same derived balance.
- Retrying a movement must not apply it twice.

---

### P0-2-11 — Push, pull, and boot initialization are not serialized

**Locations:**

- `src/lib/services/sync.ts` — `syncAllPending()`, `triggerSyncNow()`, `pullFromServer()`
- `src/app/page.tsx` — boot sequence and background jobs

**Root cause:** When a sync is already running, `syncAllPending()` returns immediately. `triggerSyncNow()` can interpret that as completion and start pull while push is still active.

`pullFromServer()` also writes `meta.seeded = true` even when the server response is partial or empty. The boot logic then treats the device as initialized. An authoritative empty server can fall back to mock seed data, while a partial response can suppress the intended initialization path.

Boot also starts background pull, deduplication, and stock reconciliation without awaiting a serialized sequence.

**Exact fix specification:**

1. Expose and await the actual in-flight push promise.
2. Serialize the complete push → pull sequence.
3. Return explicit pull states: `complete`, `partial`, `empty`, `offline`, and `failed`.
4. Set `seeded` only after a complete pull or an explicit local-initialization decision.
5. Do not inject sample data merely because the authoritative server is empty; show an initialization choice or an approved empty state.
6. Replace boot fire-and-forget jobs with a state machine:
   - initialize Dexie;
   - pull/initialize;
   - snapshot/backup;
   - run non-destructive diagnostics;
   - request approval for repairs;
   - synchronize.
7. Update `lastPullAt` only after a successful sequenced pull.

**Acceptance tests:**

- Slow push plus manual “Sync Now” must not overlap pull.
- A partial pull must leave initialization incomplete and display an actionable warning.
- A valid empty-server response must not inject mock products/customers.
- Boot must not run deduplication, reconciliation, and pull concurrently.

---

### P0-2-12 — Inventory reconciliation and damage roll-forwards can corrupt stock

**Locations:**

- `src/lib/services/repository.ts` — `InventoryService.reconcileAllProductStock()`
- `src/app/page.tsx` — one-time automatic reconciliation
- `src/components/erp/modules/Inventory.tsx` — `dayWiseRows`, post/period damage accumulation
- `src/components/erp/modules/Damages.tsx` — “Sellable Stock After Adjustment” preview

**Root cause:** `reconcileAllProductStock()` uses `hasPurchases ? 0 + purchased − sold … : currentStock`. This treats purchased products as though their opening balance were zero and leaves products without purchases unreconstructed. The automatic invocation can write the incorrect result.

Day-wise inventory also accumulates store damages as though they were sellable-stock movements. Store damages do not change sellable stock, so this inflates reconstructed opening balances and Dmg/Ret figures. The damage preview clamps projected stock to zero while the service can persist a signed negative balance.

**Exact fix specification:**

1. Remove automatic stock reconciliation from boot.
2. Persist an immutable opening balance and stock-adjustment/movement history, or derive the opening from a complete movement ledger.
3. Remove the `hasPurchases` heuristic.
4. Include only `damage_source !== 'store'` in sellable-stock roll-forwards.
5. Report store damage separately.
6. Show the signed projected balance in the damage preview with an explicit negative-stock warning.
7. Require backup, dry-run differences, and confirmation before any repair writes.
8. Use dynamic conversion factors and integer base units in all roll-forward calculations.

**Acceptance tests:**

- Opening `100`, purchase `50`, sale `20`, godown damage `3`, store damage `7` must produce opening `100`, closing `127`, and sellable Dmg/Ret `3`.
- A product with no purchases must still reconcile from its genuine opening and non-purchase movements.
- A projected negative balance must be shown as negative and match the persisted signed balance.
- Boot must not modify stock without approval.

---

### P0-2-13 — Customer bill outstanding can be wrong for paid, allocated, returned, and damaged bills

**Locations:**

- `src/lib/services/repository.ts`
  - `BillDuesService.byCustomer()`
  - `DuesService.all()`
  - `CollectionService.update()`
- `src/components/erp/modules/Collections.tsx`
  - `autoAllocateFifo()`, `saveCollection()`, `saveEditCollection()`, `BillAllocationTable`

**Root cause:**

1. Credit-sale `paid_amount` recorded at POS is not included in bill paid amounts; only collection allocations are counted.
2. Credit bills are not explicitly sorted by business date before Auto FIFO.
3. Bill-linked damages are split into `damageBySaleId` and `damageByInvoiceNo`, then combined with `Math.max()`, dropping the smaller subset.
4. Invoice-only damage rows without a matching `customer_id` can be excluded.
5. Editing a collection can reduce its amount while preserving allocations greater than the new receipt.
6. Allocation validation is not enforced in the service transaction.

**Exact fix specification:**

1. Define one canonical outstanding-bill calculation shared by Dues, Bill Dues, Collections, Route Sheet, and reports.
2. Include validated `sale.paid_amount` for credit sales without double-counting any matching collection receipt.
3. Sort credit bills by normalized business date and stable ID, then prepend the opening-balance pseudo-bill.
4. Resolve each legacy damage to one canonical sale, deduplicate by damage ID, and sum all distinct valid adjustments.
5. Support invoice-number-only damage rows by resolving the customer through the referenced sale.
6. Enforce `sum(allocations) <= collection.amount` in both UI and service.
7. Require reallocation when customer or amount changes make existing allocations invalid.
8. Reject negative, non-finite, cross-customer, and unknown-sale allocations.
9. Use the same ordering in the visible bill table and Auto FIFO.

**Acceptance tests:**

- A credit invoice of `₹1,000` with `₹200` recorded at POS must show `₹800` outstanding before collections.
- Backdated invoices must be allocated oldest-business-date first.
- Damages linked by `sale_id` and damages linked only by invoice number must both count exactly once.
- Reducing a receipt below its existing allocations must be rejected.
- Editing customer, amount, date, or payment mode must move the ledger effect exactly once.

---

## P1 — Ledger Symmetry, Runtime, Print, and Report Integrity

### P1-2-01 — Stale closures, duplicate submits, and print-state resets remain

**Locations:**

- `src/components/erp/modules/SalesBill.tsx`
  - Empty-dependency global keydown effect, `saveAndPrint()`, `resetForm()`.
- `src/components/erp/modules/PurchaseEntry.tsx`
  - Empty-dependency global keydown effect, `saveInvoice()`.
- `src/components/erp/modules/Collections.tsx`
  - `saveCollection()`.
- `src/components/erp/modules/SaleEditDialog.tsx`
  - Load effect and hydration dependencies.

**Root cause:** Window listeners registered with `[]` retain the first render's form state. Async React state alone does not prevent rapid duplicate submissions. In live POS, `saveAndPrint()` sets print state and then calls `resetForm()`, which clears `lastSavedSale` and `printOpen`. `SaleEditDialog` can re-hydrate over unsaved edits when `products` changes, skips custom/missing-product lines, omits discount/paid fields, and does not offer UPI.

**Exact fix specification:**

1. Store the latest save handler in a ref/effect event and register the window listener once.
2. Add a synchronous `useRef` in-flight lock in addition to disabled UI.
3. Add service-level idempotency keys for invoices, purchases, and receipts.
4. Separate “prepare the next bill” from “clear the printable saved bill.”
5. Reset cart/customer/invoice fields without clearing print state; open the print modal after reset.
6. Hydrate edit forms once per open/sale after required reference data is ready.
7. Preserve custom and unloadable lines as snapshots, or block saving with an explicit error.
8. Retain `discount_amount`, `paid_amount`, payment mode, and UPI support in sale edit.

**Acceptance tests:** Ctrl+Enter must save the current form, rapid repeated saves must create one document, live POS print must open after save, and reference-data refresh must not overwrite active edits.

---

### P1-2-02 — Return lifecycle symmetry and Credit Note numbering are incomplete

**Locations:**

- `src/components/erp/modules/StockReturns.tsx` — `SalesReturnTab.save()`, purchase-return save/remove handlers.
- `src/lib/services/repository.ts` — `PurchaseReturnService`, `SalesReturnService`.

**Root cause:** The sales-return UI generates a Credit Note number but passes it through a no-op expression; `SalesReturnService.create()` always generates a regular SR number. Return services physically delete rows and generally do not schedule the deleted return entity. No symmetric update operation exists for changing product, quantity, restock flag, or return type.

**Exact fix specification:**

1. Accept an explicit document number in a batch create API.
2. Use CN numbering for damage claims and define whether all lines share one CN or receive deterministic child references.
3. Implement return updates by reversing the old stock/party effect and applying the new effect in one transaction.
4. For sales returns, change sellable stock only when the old/new `restock` semantics require it.
5. Use original sale-line rate, GST, cost, and quantity snapshots.
6. Add soft deletion/tombstones before claiming synced restore support.
7. Schedule the affected return entity on create, update, and delete.

**Acceptance tests:** Change `restock` in both directions, change product/quantity/type, delete/restore repeatedly, and verify stock, customer credit, return number, and server state after each step.

---

### P1-2-03 — Historical reports and valuations use mutable master data

**Locations:**

- `src/lib/services/repository.ts` — `SaleService.recalculateProfitsFromProductRates()`, purchase-rate updates.
- `src/components/erp/modules/SalesLedger.tsx` — company filter and profit recalculation action.
- `src/components/erp/modules/GstReports.tsx` — product/company lookup.
- `src/components/erp/modules/ProductWiseSales.tsx` — return-profit estimate.
- `src/components/erp/modules/BrandWiseDamageClaim.tsx` — purchase-rate valuation.
- `src/app/api/analytics/company/route.ts` — current product company map.

**Root cause:** Historical profit/company/claim values can change when a product's current purchase rate, company, or conversion factor changes. `ProductWiseSales` estimates return profit using the product's current gross-margin ratio because the return row lacks a direct profit snapshot. Backdated purchases can also overwrite the product master's current purchase rate.

**Exact fix specification:**

1. Treat sale/purchase line cost, rate, GST, and base quantity as historical snapshots.
2. Do not recalculate historical profit unless the user explicitly approves an audited recalculation.
3. Add stable company snapshots or an approved historical mapping strategy for reports.
4. Use original sale-line cost snapshots for returns and credit notes.
5. If exact return profit cannot be derived, label it as an estimate rather than presenting it as accounting fact.
6. Apply “latest purchase rate wins” only to purchases that are actually the latest approved effective batch, not automatically to backdated entries.

**Acceptance tests:** Change product rate/company/conversion factor after posting transactions. Historical invoices, returns, GST, claims, and company reports must retain their original values.

---

### P1-2-04 — Print/PDF paths lose discounts, walk-in names, settings, or markup safety

**Locations:**

- `src/lib/print/printUtils.ts` — `buildInvoiceHtml()`, `buildTaxInvoiceHtml()`, `buildThermalHtml()`.
- `src/components/erp/modules/SalesLedger.tsx` — `quickPrint()`, `downloadPdf()`.
- `src/components/erp/modules/SalesBill.tsx` — `PrintableInvoice`.
- `src/components/erp/PrintableDSR.tsx`
- `src/components/erp/modules/RouteSheet.tsx`
- `src/components/erp/modules/PartyKhata.tsx`

**Root cause:** Direct print/thermal output omits `discount_amount`. Print builders prefer the generic customer-master name over `sale.customer_name`, which loses walk-in/custom party names. Print branding/bank constants are fragmented. Route Sheet and Party Khata interpolate values without a shared escaper. DSR and invoice share one paper-size key despite different supported values.

**Exact fix specification:**

1. Render the discount in direct-print, PDF, and thermal output.
2. Prefer `sale.customer_name` for walk-in/custom parties; use master data only for registered-party address/GSTIN enrichment.
3. Apply the same party-name rule to PDF filenames and DSR output.
4. Pass distributor settings into every print builder and centralize branding/bank values.
5. Use separate DSR and invoice paper-size storage keys with legacy-value mapping.
6. Route all dynamic print interpolation through a shared HTML escaper.
7. Test long names, `&`, `<`, quotes, and malicious markup strings.

---

### P1-2-05 — GST and analytical outputs are management summaries, not filing-ready datasets

**Locations:**

- `src/components/erp/modules/GstReports.tsx`
- `src/components/erp/modules/ProductWiseSales.tsx`
- `src/app/api/analytics/company/route.ts`
- `src/components/erp/modules/CompanyAnalytics.tsx`

**Root cause:** GSTR-1 hardcodes HSN to `—`, produces one invoice row instead of HSN/rate breakup, lacks B2B/B2C and credit-note sections, and monthly GST ignores return adjustments. Month filtering uses timezone-parsed `Date` values. Historical company attribution can be lost for deleted/unavailable products. The analytics route converts BigInt values directly to `Number` and aggregates native floats.

**Exact fix specification:**

1. Either relabel exports explicitly as management summaries or build filing-oriented datasets.
2. For filing-oriented output, use line-level HSN, tax type, place of supply, rate-wise breakup, return/credit-note records, and reconciliation totals.
3. Compare normalized `YYYY-MM-DD`/month strings instead of timezone-parsed dates.
4. Use stable historical company snapshots.
5. Use checked BigInt serialization and Decimal aggregation.
6. Keep management-summary and filing datasets explicitly separate so one is not mistaken for the other.

---

### P1-2-06 — OCR values are not validated before becoming purchase data

**Locations:**

- `src/lib/ocr/invoiceScanner.ts`
- `src/app/api/ocr/route.ts`
- `src/components/erp/modules/PurchaseEntry.tsx`

**Root cause:** `Number(...) || 0` coercion, missing date normalization, negative/zero quantity acceptance, and heuristic product matches can produce invalid purchase drafts. The API and client trust boundary do not share a strict validation contract.

**Exact fix specification:**

1. Validate and normalize OCR output at the API boundary and again before purchase creation.
2. Preserve missing optional values as null/undefined rather than inventing GSTIN, HSN, batch, or product IDs.
3. Require finite positive quantities and finite non-negative rates before adding a line.
4. Normalize invoice dates to valid `YYYY-MM-DD`.
5. Require operator review for low-confidence matches and all required header fields.
6. Keep raw OCR output separate for troubleshooting.
7. Never push an unreviewed OCR draft directly to the server.

---

### P1-2-07 — Backup restore can erase data before validating the backup shape

**Locations:**

- `src/lib/services/repository.ts` — `BackupService.import()`
- `src/components/erp/modules/Settings.tsx` — `handleImport()`

**Root cause:** Import clears all tables before validating that the parsed JSON is a compatible backup. A valid JSON object with the wrong shape can therefore result in an empty local database and a seeded marker.

**Exact fix specification:**

1. Parse and validate the complete backup before opening the destructive transaction.
2. Check schema version, table shapes, required fields, IDs, and row counts.
3. Show a confirmation summary before replacing data.
4. Create a pre-import safety export where browser storage permits.
5. Perform clear-and-restore atomically and roll back on any validation or write failure.
6. Treat imported IDs as potentially colliding with other devices; route them through the approved sync identity strategy.

---

### P1-2-08 — Confirmed helper edge cases can still produce incorrect display/calculation values

**Location:** `src/lib/utils/format.ts`

**Findings and fixes:**

1. `amountToWords()` uses native paise arithmetic and can emit a `100`-paise component after rounding.
   - Use Decimal, round to two decimals first, derive integer paise, normalize carry into rupees, and support/reject out-of-range crore values explicitly.
2. `formatGramsToKgGm()` uses asymmetric floor/remainder behaviour for negatives.
   - Format sign plus absolute magnitude, then restore the sign.
3. `toBaseGrams()` matches only exact `'Kg'`.
   - Normalize units and define a fractional-Gram policy.
4. `formatINR()`, `formatNumber()`, `round2()`, and `calcDecimalLine()` can turn invalid values into zero through `value || 0`.
   - Reject non-finite financial inputs instead of presenting corruption as a legitimate zero.
5. `normalizeDateKey()` returns non-`YYYY-M-D` strings unchanged.
   - Return a validity indicator or controlled fallback so mixed legacy formats do not sort incorrectly.

**Acceptance tests:** Include `1.005`, `1.999`, `2.675`, `99.99`, negative Grams, unknown units, `NaN`, invalid dates, and the maximum approved invoice amount.

---

### P1-2-09 — Network listener ownership and sync UI timers can leak or interfere

**Locations:**

- `src/components/erp/SyncProvider.tsx`
- `src/components/erp/SyncStatusBadge.tsx`
- `src/lib/services/sync.ts` — `initNetworkListeners()`

**Root cause:** Both provider and badge initialize network listeners. The module-level `periodicTimer` is shared, but each caller's cleanup can clear it while another caller is still mounted. The badge's state listener creates “just synced” timers without retaining/clearing them, and repeated notifications can restart the flash.

**Exact fix specification:**

1. Initialize the network lifecycle exactly once in `SyncProvider`.
2. Have the badge subscribe only to state.
3. Reference-count any shared listener or keep its cleanup owned by the single provider.
4. Store and clear badge timers on state changes/unmount.
5. Add error handling to manual sync UI handlers.

---

### P1-2-10 — Party Khata and Route Sheet can misstate receivables

**Locations:**

- `src/components/erp/modules/PartyKhata.tsx`
- `src/components/erp/modules/RouteSheet.tsx`

**Root cause:** Party Khata debits every sale without a matching settlement for Cash/UPI sales, so its closing balance can disagree with dues. Route Sheet subtracts all of today's bills, including Cash/UPI, from credit-only dues when calculating previous due.

**Exact fix specification:**

1. For a receivables ledger, include credit sales only or add matching settlement entries for paid modes.
2. Reconcile Party Khata closing to the canonical dues service.
3. Calculate previous due from bill-level outstanding balances or subtract only today's credit-sale component.
4. Display Cash/UPI collections separately from credit outstanding.

---

## P2 — UI, Loading, Formatting, and Maintainability

### P2-2-01 — Loading and valid-empty states remain indistinguishable

**Locations:** `Dashboard.tsx`, `GstReports.tsx`, `ProductWiseSales.tsx`, `BrandWiseDamageClaim.tsx`, `RouteSheet.tsx`, and `use-erp.ts` consumers.

**Root cause:** `undefined` live-query results are commonly converted with `?? []`, causing false zero totals or “No records” flashes. Query errors do not always have a presentation path.

**Fix specification:** Use a shared query-state wrapper for loading, empty, error, and retry states. Do not reopen the already-fixed `RecycleBin` async-state initializer issue.

---

### P2-2-02 — Ledger filters and copy still differ from current behaviour

**Location:** `src/components/erp/modules/SalesLedger.tsx`

**Findings:** The payment-mode filter omits UPI, and the delete confirmation says stock is not restored even though `SaleService.remove()` currently restores it.

**Fix specification:** Add UPI consistently to filters/edit controls and make deletion/restoration wording match the verified service behaviour after the sale-lifecycle fixes.

---

### P2-2-03 — Mobile tables, numeric alignment, and typography remain inconsistent

**Locations:** Wide ERP modules and `src/app/globals.css`.

**Fix specification:** Add priority-column/card layouts, sticky identifiers/actions, visible scroll affordances, right-aligned `tabular-nums` financial columns, consistent precision, and readable rem-based type tokens. Retain dense desktop mode but test mobile and tablet widths.

---

### P2-2-04 — Custom interaction and print settings need consolidation

**Locations:** `Combobox.tsx`, custom overlays, `RateList.tsx`, `PrintableDSR.tsx`, and print callers.

**Fix specification:** Standardize focus/Escape/keyboard behaviour, programmatic labels, and Enter/Space activation. Label Rate List MRP as an approximation unless a real MRP field is added. Consolidate print paper-size and branding settings rather than duplicating constants.

---

### P2-2-05 — Status/performance and operator feedback can be improved

**Locations:** `src/app/api/sync/status/route.ts`, `src/app/api/sync/pull/route.ts`, `src/components/erp/modules/PurchaseEntry.tsx`, `src/components/erp/modules/RateList.tsx`.

**Findings:**

- Status error text refers to PostgreSQL although the loaded backend is Turso/libSQL.
- Pull queries are sequential and pending-count scans load entire tables.
- Re-adding an existing loose product in Purchase Entry does not increment `pcsQty`.
- Status counts can include soft-deleted rows without explaining the difference from active client records.

**Fix specification:** Correct backend wording, measure before optimizing, use indexed/selective pending queries where safe, fix loose re-add quantity behaviour, and document active-versus-total counts.

---

## Prisma Required-Field Validation Matrix

This matrix is the minimum push-validation surface. “Required” below refers to the loaded Prisma schema; business validation may be stricter than Prisma.

| Entity | Required fields requiring explicit validation |
|---|---|
| Common identity | `localId` for every business model |
| `Product` | `sku`, `companyName`, `name`, `hsnCode`, `baseUnit`, `outerUnit`, `conversionFactor`, `purchaseRatePerOuterUnit`, `purchaseRatePerPiece`, `sellingRatePerPiece`, `sellingRatePerOuterUnit`, `gstPercent`, `openingStockPcs`, `createdAt` |
| `Customer` | `customerId`, `name`, `routeArea`, `phone`, `openingBalance`, `createdAt` |
| `Purchase` | `billNo`, `date`, `supplierName`, `productId`, `productSku`, `productName`, `hsnCode`, `bagQty`, `pcsQty`, `totalPcs`, `purchaseRate`, `gstPercent`, `taxableAmount`, `cgst`, `sgst`, `totalAmount`, `createdAt` |
| `Sale` | `invoiceNo`, `date`, `customerId`, `customerName`, `paymentMode`, `subtotal`, `cgst`, `sgst`, `totalAmount`, `totalProfit`, `totalMarginPercent`, `paidAmount`, `createdAt`; validate defaultable `discountAmount` and `isDeleted` rather than passing invalid explicit values |
| `SaleItem` | `saleLocalId`, `productName`, `productSku`, `hsnCode`, `quantityPcs`, `rate`, `gstPercent`, `taxableAmount`, `cgst`, `sgst`, `total`, `purchaseRate`, `itemProfit`, `itemMarginPercent`; `productId` is nullable; `createdAt` has a default |
| `Collection` | `date`, `customerId`, `customerName`, `amount`, `paymentMode`, `createdAt`; `billAllocations` is a nullable String requiring JSON validation |
| `DistributorSetting` | `storeName`, `gstin`, `address`, `phone`, `email`, `invoicePrefix`, `state` |
| `Damage` | `date`, `productId`, `productSku`, `productName`, `hsnCode`, `bagQty`, `pcsQty`, `totalPcs`, `reason`, `expenseValue`, `createdAt`; validate defaultable `damageSource` |
| `PurchaseReturn` | `date`, `returnNo`, `supplierName`, `productId`, `productSku`, `productName`, `hsnCode`, `bagQty`, `pcsQty`, `totalPcs`, `purchaseRate`, `purchaseRatePerPcs`, `gstPercent`, `taxableAmount`, `cgst`, `sgst`, `totalAmount`, `createdAt` |
| `SalesReturn` | `date`, `returnNo`, `customerId`, `customerName`, `productId`, `productSku`, `productName`, `hsnCode`, `bagQty`, `pcsQty`, `totalPcs`, `salesRatePerPcs`, `gstPercent`, `taxableAmount`, `cgst`, `sgst`, `totalAmount`, `restock`, `createdAt` |
| `SyncAuditLog` | `eventType`, `status`; optional BigInt audit fields still require checked conversion |

Additional rules:

- Optional Prisma fields may be null, but malformed dates and wrong-type values still require validation.
- Required Prisma strings can technically store `''`; business identifiers must still reject empty/whitespace-only values.
- `createdAt` must not blindly inherit the business-`date` fallback.
- `restock`, `isLoose`, and `isDeleted` require real booleans.
- Foreign-key IDs and denormalized name/SKU snapshots must be internally consistent.
- Analytics and sync responses must not convert unsafe 64-bit values to `Number`.

---

## Stock and Party-Ledger Acceptance Matrix

| Operation | Stock assertion | Ledger/report assertion |
|---|---|---|
| Sale create/edit/delete/restore | Only the active item generation affects stock; repeated operations are idempotent | Discount, GST, profit, dues, CSV, and print reconcile |
| Purchase create/edit/delete/restore | Old product effect is reversed before applying a new product effect | Supplier history and any payable calculation use the same snapshots |
| Sales Return create/edit/delete/restore | Only effective restock transitions add sellable stock | Customer credit/outstanding changes exactly once |
| Purchase Return create/edit/delete/restore | Returned base quantity is removed/restored exactly once | Supplier history/payable changes exactly once |
| Collection create/edit/delete/restore | No direct stock effect | Allocations never exceed receipt; old/new customer balances reconcile |
| Godown Damage create/edit/delete/restore | Signed sellable stock changes exactly once | Expense/claim reports use the same quantity and value |
| Store Damage create/edit/delete/restore | Sellable stock remains unchanged | Customer/bill/claim adjustment changes exactly once |
| Product conversion/rate change | Historical base quantities remain unchanged | Historical profit/GST/returns remain unchanged |
| Two-device offline mutation | Both movements survive; no last-write-wins loss | Fresh-device reports converge to the same result |
| Pull after local delete | Tombstone does not resurrect the row | Counts, pending state, and reports agree |

---

## Phased Execution Roadmap

### Rules for every batch

- Keep each batch to **2–4 files**, including a new test file where useful.
- Implement one batch at a time and obtain approval before starting it.
- Add target files to the chat before editing.
- Export/back up data before schema, identity, stock, or destructive-data changes.
- Keep old and new calculation engines in shadow comparison until parity is approved.
- Do not combine schema identity migration with UI redesign.
- Each batch must pass its focused tests and a clean type-check.

### Emergency sequencing note

Although the push hotfix is listed as Batch 4.1, it should be pulled forward immediately if production push sync is active. It addresses the confirmed sale-item deletion path and should not wait for cosmetic or reporting work.

## Phase 3 — Calculation, Unit, Ledger, and Report Correctness

### Batch 3.1 — Calculation core and helper regressions

**Files:**

1. `src/lib/utils/format.ts`
2. `src/lib/utils/format.test.ts` — new
3. `package.json` — only if a test runner/script requires approval

**Findings:** `P0-2-05`, `P0-2-06`, `P0-2-07`, `P1-2-08`.

**Work:**

- Add Decimal-based amount-to-words, negative Gram formatting, unit normalization, finite-input guards, and discount-rounding coverage.
- Establish the canonical loose quantity representation.
- Add fixtures for half-up rounding, odd paise, fractional rates, negative quantities, invalid dates, and non-finite values.

**Exit gate:** Helper tests pass and existing fixed local-date behaviour remains unchanged.

---

### Batch 3.2 — Sales billing, sale edit, and print calculation

**Files:**

1. `src/components/erp/modules/SalesBill.tsx`
2. `src/components/erp/modules/SaleEditDialog.tsx`
3. `src/lib/print/printUtils.ts`
4. `src/test/sales-billing.test.ts` — new

**Findings:** `P0-2-05`, `P0-2-06`, `P0-2-07`, `P1-2-01`, `P1-2-04`.

**Work:**

- Complete Decimal consumer migration and integer Gram handling.
- Implement discount allocation and discount-aware profit.
- Fix stale shortcut handlers, synchronous save locks, print-state reset, and edit hydration.
- Preserve custom lines, discount, paid amount, and UPI in sale edit.
- Render discount and correct walk-in names in direct print/PDF.

**Exit gate:** On-screen, saved, edited, returned, CSV, direct-print, and PDF values reconcile for all sales fixtures.

---

### Batch 3.3 — Product rate computation and opening-stock lock

**Files:**

1. `src/components/erp/modules/ProductMaster.tsx`
2. `src/lib/services/repository.ts`
3. `src/test/product-stock-lock.test.ts` — new

**Findings:** `P0-2-04`, `P0-2-05`, `P1-2-03`.

**Work:**

- Omit stock from normal product edits.
- Add an explicit stock-adjustment command with optimistic concurrency.
- Migrate remaining rate helpers to Decimal without premature unit-rate rounding.
- Preserve historical rates and conversion snapshots.

**Exit gate:** A stale product form cannot overwrite live stock, and rate edits do not rewrite historical transactions.

---

### Batch 3.4 — Returns and collection allocation

**Files:**

1. `src/components/erp/modules/StockReturns.tsx`
2. `src/components/erp/modules/Collections.tsx`
3. `src/lib/services/repository.ts`
4. `src/test/returns-collections.test.ts` — new

**Findings:** `P0-2-05`, `P0-2-13`, `P1-2-02`.

**Work:**

- Migrate return and allocation math to Decimal.
- Implement canonical bill-outstanding calculation, FIFO ordering, and damage aggregation.
- Enforce allocation invariants in the service.
- Add symmetric return lifecycle operations and explicit Credit Note numbering.

**Exit gate:** Return, payment, damage-adjustment, and customer-outstanding fixtures reconcile after create/edit/delete/restore.

---

### Batch 3.5 — Inventory and damage roll-forward

**Files:**

1. `src/components/erp/modules/Inventory.tsx`
2. `src/components/erp/modules/Damages.tsx`
3. `src/components/erp/modules/BrandWiseDamageClaim.tsx`
4. `src/test/inventory-damage.test.ts` — new

**Findings:** `P0-2-05`, `P0-2-06`, `P0-2-12`, `P1-2-03`.

**Work:**

- Separate store and godown damage effects.
- Remove display clamps and expose signed stock.
- Use integer base quantities and Decimal claim valuation.
- Remove reliance on the unsafe automatic reconciliation heuristic.

**Exit gate:** The `100 / 50 / 20 / 3 / 7` fixture produces opening `100`, closing `127`, and sellable Dmg/Ret `3`.

---

### Batch 3.6 — Party receivables, GST, and product reports

**Files:**

1. `src/components/erp/modules/RouteSheet.tsx`
2. `src/components/erp/modules/PartyKhata.tsx`
3. `src/components/erp/modules/GstReports.tsx`
4. `src/components/erp/modules/ProductWiseSales.tsx`

**Findings:** `P0-2-05`, `P1-2-05`, `P1-2-10`.

**Work:**

- Correct previous-due and Party Khata settlement semantics.
- Use normalized string month/date filtering.
- Separate management summaries from filing-ready GST datasets.
- Use historical company/cost snapshots and Decimal report aggregation.

**Exit gate:** Party Khata equals canonical dues, Route Sheet previous due is correct, and reports reconcile to the same line-level dataset.

---

### Batch 3.7 — Remaining reports, analytics, and print consumers

**Files:**

1. `src/components/erp/modules/MonthlyBillSummary.tsx`
2. `src/app/api/analytics/company/route.ts`
3. `src/components/erp/modules/SalesLedger.tsx`
4. `src/components/erp/PrintableDSR.tsx`

**Findings:** `P0-2-05`, `P0-2-08`, `P1-2-04`, `P1-2-05`, `P2-2-02`.

**Work:**

- Use Decimal report sums and checked BigInt serialization.
- Preserve historical company attribution.
- Correct walk-in naming in DSR and ledger PDF output.
- Add UPI filter/copy consistency and Decimal monthly/DSR totals.

**Exit gate:** Monthly, company, DSR, ledger, and analytics outputs match invoice/return source data without precision loss.

## Phase 4 — Sync Durability, Boot Safety, and Runtime Hardening

### Batch 4.1 — Emergency push integrity and payload validation

**Files:**

1. `src/app/api/sync/push/route.ts`
2. `src/app/api/sync/pull/route.ts`
3. `src/test/sync-push-integrity.test.ts` — new

**Findings:** `P0-2-01`, `P0-2-08`.

**Work:**

- Remove the unconditional sale-item `deleteMany()`.
- Add full-generation, transactional replacement only where explicitly required.
- Implement the Prisma required-field validation matrix.
- Reject invalid IDs, non-finite numbers, malformed dates, invalid booleans, and malformed `billAllocations`.
- Add checked BigInt serialization and field-level errors.

**Exit gate:** Header-only sale pushes cannot remove items, and every required-field invalid-input fixture fails safely without partial unintended writes.

---

### Batch 4.2 — Sale lifecycle and non-destructive boot

**Files:**

1. `src/lib/services/repository.ts`
2. `src/app/page.tsx`
3. `src/components/erp/modules/SalesLedger.tsx`
4. `src/test/sale-lifecycle-boot.test.ts` — new

**Findings:** `P0-2-02`, `P0-2-03`, `P0-2-11`, `P1-2-03`.

**Work:**

- Process only active sale-item generations for stock and cascades.
- Add generation/cascade metadata for restore.
- Remove boot-time automatic deduplication and automatic stock repair.
- Replace cleanup with dry-run/approved exact-duplicate handling.
- Serialize the boot state machine.

**Exit gate:** Repeated sale edits/delete/restore are idempotent, legitimate multi-batch lines survive, and boot performs no destructive repair.

---

### Batch 4.3 — Durable identity, outbox, tombstones, and stock movements

**Files:**

1. `src/lib/db/dexie.ts`
2. `prisma/schema.prisma`
3. `src/lib/services/sync.ts`
4. `src/lib/services/repository.ts`

**Findings:** `P0-2-09`, `P0-2-10`, `P1-2-02`.

**Work:**

- Add UUID `sync_id`, revisions, outbox, tombstones, and required indexes using an expand-only migration.
- Add idempotent stock-movement records.
- Acknowledge only the exact uploaded revision.
- Allocate collision-safe document identities.
- Provide a backward-compatible `localId` mapping and rollback/export path.

**Exit gate:** Two-device stock movements converge, in-flight edits remain pending, deletes do not resurrect, and existing data migrates without relationship loss.

---

### Batch 4.4 — Push/pull sequencing and sync lifecycle UI

**Files:**

1. `src/lib/services/sync.ts`
2. `src/components/erp/SyncProvider.tsx`
3. `src/components/erp/SyncStatusBadge.tsx`
4. `src/components/erp/modules/Settings.tsx`

**Findings:** `P0-2-11`, `P1-2-07`, `P1-2-09`.

**Work:**

- Await the actual in-flight push before pull.
- Return explicit complete/partial/empty/offline/failed states.
- Set initialization markers only after approved transitions.
- Initialize network listeners once and clean up badge timers correctly.
- Validate backups before clearing local data.

**Exit gate:** Manual sync cannot overlap phases, partial pulls do not mark the device initialized, and restore cannot erase data on a malformed backup.

---

### Batch 4.5 — Purchase and return runtime safety

**Files:**

1. `src/components/erp/modules/PurchaseEntry.tsx`
2. `src/components/erp/modules/StockReturns.tsx`
3. `src/lib/services/repository.ts`
4. `src/test/purchase-return-runtime.test.ts` — new

**Findings:** `P1-2-01`, `P1-2-02`, `P1-2-03`, `P2-2-05`.

**Work:**

- Fix stale Ctrl+Enter handlers and synchronous save locks.
- Handle loose re-add quantity correctly.
- Correct purchase product-change stock handling or prohibit product changes.
- Complete return numbering, sync scheduling, and symmetric updates.

**Exit gate:** Rapid repeated saves create one document, current shortcuts use current form state, and purchase/return edits preserve stock and party balances.

---

### Batch 4.6 — Customer uniqueness and backup/restore hardening

**Files:**

1. `src/components/erp/modules/CustomerMaster.tsx`
2. `src/lib/services/repository.ts`
3. `src/components/erp/modules/Settings.tsx`
4. `src/test/customer-backup.test.ts` — new

**Findings:** `P0-2-09`, `P1-2-07`.

**Work:**

- Run duplicate customer-code checks in Add and Edit modes.
- Enforce uniqueness in `CustomerService`.
- Reserve tombstoned codes during renumbering.
- Complete backup validation, safety export, and atomic restore.

**Exit gate:** Duplicate codes are rejected at UI and service boundaries, and invalid backups leave the existing database untouched.

---

### Batch 4.7 — OCR and sync-status contract

**Files:**

1. `src/app/api/ocr/route.ts`
2. `src/lib/ocr/invoiceScanner.ts`
3. `src/components/erp/modules/PurchaseEntry.tsx`
4. `src/app/api/sync/status/route.ts`

**Findings:** `P1-2-06`, `P2-2-05`.

**Work:**

- Validate OCR quantities, rates, dates, and product matches before purchase creation.
- Correct backend wording and document active-versus-total status counts.
- Keep OCR drafts unreviewed until operator confirmation.

**Exit gate:** Malformed OCR cannot reach sync as an invalid purchase, and status responses are precise and consistent with client counts.

---

### Batch 4.8 — Loading, accessibility, and responsive polish

**Files:**

1. `src/components/erp/modules/Dashboard.tsx`
2. `src/components/erp/modules/ProductWiseSales.tsx`
3. `src/components/erp/Combobox.tsx`
4. `src/app/globals.css`

**Findings:** `P2-2-01`, `P2-2-03`, `P2-2-04`.

**Work:**

- Add loading/empty/error distinctions.
- Improve numeric alignment, responsive tables, touch targets, and typography.
- Standardize combobox keyboard/focus/label behaviour.

**Exit gate:** Rejected queries never show false empty states, keyboard-only operation works, and financial columns remain readable on desktop and mobile.

---

## Release Gates

### Calculation and reporting

- Every invoice satisfies its approved discount/GST/total identity.
- Printed and CSV values equal saved values.
- Company-filtered and whole-invoice reports reconcile.
- Return, claim, and profit reports use historical snapshots.
- No financial invalid input is displayed as a legitimate zero.

### Inventory and ledgers

- Sale, purchase, return, damage, and collection acceptance matrices pass repeatedly.
- Store damage never enters sellable-stock movement.
- Party Khata, Route Sheet, Collections, and Dashboard dues agree.
- Negative stock remains signed and visible.

### Sync and runtime

- Header-only sale pushes cannot delete server items.
- Every required Prisma field has invalid-input coverage.
- Fresh-device pulls reproduce active invoice lines exactly.
- Deletes do not resurrect.
- In-flight edits remain pending.
- Two offline devices converge without losing stock movements.
- Partial pulls do not mark initialization complete.
- No destructive repair or deduplication runs automatically at boot.

### Operational readiness

- A full local backup and server export exist before migration.
- Migration and rollback have been rehearsed on a copy of production data.
- All P0 items are closed or explicitly proven not applicable.
- Remaining P1/P2 items have an approved schedule and owner.

---

**Implementation remains blocked until individual batches are approved. This document does not authorize changes to existing source files.**
