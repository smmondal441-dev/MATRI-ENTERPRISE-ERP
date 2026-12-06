# AUDIT_FIX_PLAN.md

> **Scope:** Audit and implementation checklist only. No `src/**`, `prisma/**`, or `package.json` changes are authorized until approved.
>
> **Current-state guardrails:** Preserve the signed stock arithmetic in `SaleService`, the `originalItemQtys` stock-cap correction in `SalesBill.tsx`, and active-row filtering in `useAllSaleItems()`. Exact line numbers may shift as files change; the named files and components/functions below are the authoritative locations.

## P0 — Critical Data & Calculation Bugs

### Inventory and sales integrity

- [ ] **P0-01 — Repeated sale edits, deletes, and restores process historical tombstones and corrupt stock.**
  - **Location:** `src/lib/services/repository.ts` — `SaleService.update()`, `remove()`, and `restore()`.
  - **Root cause:** All three methods read every `sale_items` row for a sale without filtering `is_deleted`. Each edit restores stock for previous tombstoned versions; `restore()` also revives every historical version.
  - **Proposed fix:** Process only active items for stock and normal cascades. Add a cascade-batch or `deleted_with_sale` marker so restore revives only items deleted by that sale deletion. Make edit/delete/restore idempotent and add edit `10 → 12 → 8 Pcs`, followed by delete and restore, regression tests.

- [ ] **P0-02 — Automatic “deduplication” can delete legitimate same-product lines.**
  - **Location:** `src/lib/services/repository.ts` — `SaleService.deduplicateSaleItems()`; `src/app/page.tsx` — boot-time auto-dedup; `src/components/erp/modules/SalesLedger.tsx` — cleanup dialog.
  - **Root cause:** Every active line with the same `sale_id + product_id` is treated as a ghost and all but the highest ID are deleted, regardless of rate, quantity, batch, or intent. The dialog incorrectly says legitimate multi-batch lines are untouched.
  - **Proposed fix:** Replace product-only grouping with verified edit-generation metadata or a conservative exact-duplicate rule. Remove destructive boot execution, provide a dry-run report and explicit confirmation, and recalculate totals only after validated cleanup.

- [ ] **P0-03 — Stock reconciliation erases genuine opening stock for products with purchases.**
  - **Location:** `src/lib/services/repository.ts` — `InventoryService.reconcileAllProductStock()`; `src/app/page.tsx` — automatic invocation.
  - **Root cause:** `hasPurchases ? 0 + purchased − sold … : currentStock` assumes purchased products started at zero. For example, opening `100`, purchase `50`, sale `20` incorrectly reconciles to `30`; products without purchases receive no reconciliation at all.
  - **Proposed fix:** Persist an immutable opening balance plus a stock-adjustment/movement ledger, or derive stock from a complete movement history. Remove the `hasPurchases` heuristic and silent automatic repair; require a backed-up, reviewed migration for affected data.

- [ ] **P0-04 — Day-wise inventory incorrectly treats store damages as sellable-stock movements.**
  - **Location:** `src/components/erp/modules/Inventory.tsx` — `dayWiseRows`, `postDamaged`, `periodDamaged`, and `period_dmg_ret_pcs`.
  - **Root cause:** All damages are accumulated even though `damage_source === 'store'` never changes `product.opening_stock_pcs`. This inflates the reconstructed opening balance and Dmg/Ret column.
  - **Proposed fix:** Include only `damage_source !== 'store'` in sellable-stock roll-forwards and report store damage separately. Regression: opening `100`, purchase `50`, sale `20`, godown damage `3`, store damage `7` must produce opening `100` and closing `127`, with Dmg/Ret `3`.

- [ ] **P0-05 — Negative stock remains clamped in the damage preview.**
  - **Location:** `src/components/erp/modules/Damages.tsx` — “Sellable Stock After Adjustment” preview.
  - **Root cause:** The preview uses `Math.max(0, currentStock − totalPcs)`, while `DamageService.create()` persists a signed negative balance. The UI can show zero while the ledger becomes negative.
  - **Proposed fix:** Remove the display clamp and show the signed projected balance with an explicit negative-stock warning. Verify damage, sale, purchase, return, edit, and restore paths all preserve signed arithmetic.

- [ ] **P0-06 — UTC-based business dates can assign transactions and dashboard totals to the wrong Indian calendar day.**
  - **Location:** `src/lib/utils/format.ts` — `todayISO()`, `formatDate()`; `src/components/erp/modules/Dashboard.tsx` — weekly chart; `src/components/erp/modules/GstReports.tsx` — month filtering.
  - **Root cause:** `toISOString().slice(0, 10)` uses UTC; from `00:00–05:29 IST`, the default business date can still be the previous UTC date. Parsing date-only strings through `Date` also makes period logic timezone-dependent.
  - **Proposed fix:** Add a local-calendar `todayISO()` using local year/month/day, use it for chart buckets and defaults, and compare normalized `YYYY-MM-DD`/month strings instead of timezone-parsed dates.

- [ ] **P0-07 — Bill-level discounts are omitted from profit and company-filtered report totals.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — `totals`; `src/lib/services/repository.ts` — `SaleService.create()`, `update()`, `recalculateProfitsFromProductRates()`; `src/components/erp/modules/GstReports.tsx`; `ProductWiseSales.tsx`; `SalesLedger.tsx`.
  - **Root cause:** Item profit and item totals are calculated before the header discount, while `total_amount` is after discount. Profit is overstated; company-filtered GST/product reports use undiscounted item totals, while company-filtered ledger views use whole-invoice header totals.
  - **Proposed fix:** Introduce deterministic discount allocation across taxable lines, then derive net taxable, GST, revenue, and profit from allocated paise amounts. Define how whole-invoice ledger totals and company-specific totals are presented so each reconciles explicitly.

- [ ] **P0-08 — Floating-point multiplication and summation can create paise drift in GST, totals, and profit.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — `computedItems`; `PurchaseEntry.tsx` — `computedItems` and `computeEditTotals()`; `GstReports.tsx` — reducers; `SaleEditDialog.tsx`; `StockReturns.tsx`.
  - **Root cause:** Rates, quantities, GST percentages, and report sums use unrestricted JavaScript binary floating point with no single rounding boundary or odd-paise policy.
  - **Proposed fix:** Implement the P1 calculation layer: decimal rate math with `big.js`, one explicit conversion to integer paise, Dinero-based line/header calculations, deterministic CGST/SGST rounding, and totals formed only from integer paise.

### Billing, documents, and collections

- [ ] **P0-09 — Direct-print and PDF invoices omit the discount, so printed figures do not add up.**
  - **Location:** `src/lib/print/printUtils.ts` — `buildTaxInvoiceHtml()` and `buildThermalHtml()`; callers in `SalesLedger.tsx` and `SalesBill.tsx`.
  - **Root cause:** The iframe print path renders subtotal, CGST, SGST, and grand total but no `discount_amount` row, unlike the on-screen `PrintableInvoice`.
  - **Proposed fix:** Render a conditional discount row in both print layouts and test that `subtotal + tax − discount = grand total`.

- [ ] **P0-10 — Reprinted walk-in invoices can lose the actual custom party name.**
  - **Location:** `src/lib/print/printUtils.ts` — `buildInvoiceHtml()`; `src/components/erp/modules/SalesLedger.tsx` — `quickPrint()` and `downloadPdf()`; `src/components/erp/modules/SalesBill.tsx` — `PrintableInvoice`.
  - **Root cause:** Printing prefers `customer?.name`; a walk-in sale resolves to the generic “Walk-in Customer” master, while the real party name is stored on `sale.customer_name`. The PDF filename repeats the same preference.
  - **Proposed fix:** Prefer the sale’s customer-name snapshot for walk-in/custom parties and use master data only for registered-party address/GSTIN enrichment. Apply the same rule to print output and PDF filenames.

- [ ] **P0-11 — The legacy sale-edit dialog can silently delete lines and reset commercial fields.**
  - **Location:** `src/components/erp/modules/SaleEditDialog.tsx` — load effect, `computedItems`, and `handleSave()`.
  - **Root cause:** Missing/deleted-product lines and custom `product_id = null` items are skipped; changes to `products` re-run hydration and can overwrite unsaved edits. `discount_amount` and `paid_amount` are omitted from the update draft, resetting them, and the UI offers no UPI mode.
  - **Proposed fix:** Preserve unloadable lines as snapshots or block saving with an explicit error. Support custom items and UPI, retain discount/payment/paid fields, and hydrate once per open/sale only after reference data is ready.

- [ ] **P0-12 — Universal bill edit hydration can misclassify product lines or walk-in parties.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — edit-mode load effect.
  - **Root cause:** The effect uses `products` and `customers` but omits them from its dependency/readiness logic. If either is still undefined, catalog items become custom lines and walk-in mode may not be detected; later data arrival does not repair the form.
  - **Proposed fix:** Gate hydration on required reference data, key it to the open `editSaleId`, and distinguish loading from a genuinely absent product. Never silently convert an unresolved catalog line into an unlisted item or overwrite active user edits.

- [ ] **P0-13 — Global save shortcuts use stale closures and saves lack synchronous duplicate-submit guards.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — global key effect and `saveAndPrint()`; `PurchaseEntry.tsx` — global key effect and `saveInvoice()`; `Collections.tsx` — `saveCollection()`.
  - **Root cause:** Window listeners registered with `[]` retain the first render’s empty form state. Save handlers also rely on asynchronous React state rather than an immediate in-flight lock, permitting rapid duplicate submissions.
  - **Proposed fix:** Store the latest handler in a ref/effect event and register the listener once. Guard every save with a synchronous `useRef` lock plus disabled UI, and add service-level idempotency keys for invoices, purchases, and receipts.

- [ ] **P0-14 — Live POS “Save & Print” clears the print state before the modal can open.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — `saveAndPrint()` and `resetForm()`.
  - **Root cause:** The save path sets `lastSavedSale`/`printOpen`, then calls `resetForm()`, which sets both back to `null`/`false`; the success toast still claims printing occurred.
  - **Proposed fix:** Separate preparing the next bill from clearing the printable saved bill. Reset form/cart/invoice fields without touching print state, then open the modal after reset.

- [ ] **P0-15 — Purchase editing can apply stock/rate changes to the wrong product if `product_id` changes.**
  - **Location:** `src/lib/services/repository.ts` — `PurchaseService.update()`.
  - **Root cause:** The service loads the old product from `existing.product_id` but later writes stock and rate data to `patch.product_id`, mixing two product identities if the product changes.
  - **Proposed fix:** Either prohibit product changes or load old/new products separately, revert old stock, apply new stock/rate to the new product, and recalculate from the correct conversion settings.

- [ ] **P0-16 — “Auto FIFO” allocation is not chronological for backdated invoices.**
  - **Location:** `src/lib/services/repository.ts` — `BillDuesService.byCustomer()`; `src/components/erp/modules/Collections.tsx` — `autoAllocateFifo()`.
  - **Root cause:** `db.sales.toArray()` supplies primary-key order, not business-date order, although the UI describes the list as oldest-first. Later-entered backdated bills can therefore be allocated incorrectly.
  - **Proposed fix:** Sort credit bills by normalized business date and ID, then prepend the opening-balance pseudo-bill. Share the same ordering between the table and FIFO allocator.

- [ ] **P0-17 — Bill-wise damage fallback can undercount adjustments.**
  - **Location:** `src/lib/services/repository.ts` — `BillDuesService.byCustomer()`, `billLinkedDamages`, `damageBySaleId`, and `damageByInvoiceNo`.
  - **Root cause:** Damages linked by `sale_id` and damages linked only by invoice number are summed into separate maps and combined with `Math.max()`, dropping the smaller subset. Invoice-only rows can also be excluded during customer filtering.
  - **Proposed fix:** Resolve every legacy damage to one canonical sale, deduplicate by damage ID, and sum all distinct linked damages. Persist `sale_id` on new records and test mixed-reference cases.

- [ ] **P0-18 — Editing a collection can leave allocations greater than the receipt.**
  - **Location:** `src/components/erp/modules/Collections.tsx` — `saveEditCollection()`; `src/lib/services/repository.ts` — `CollectionService.update()`.
  - **Root cause:** The amount can be reduced while existing `bill_allocations` are preserved, with no UI or service invariant checking allocation sum against amount.
  - **Proposed fix:** Require reallocation where necessary and reject `allocatedTotal > amount` in both the dialog and service transaction.

- [ ] **P0-19 — Customer duplicate-code prevention is skipped in Add mode.**
  - **Location:** `src/components/erp/modules/CustomerMaster.tsx` — duplicate-check effect and `save()`; `src/lib/services/repository.ts` — `CustomerService.create()`/`update()`.
  - **Root cause:** The effect returns whenever `editingId == null`, so Add mode never performs the live check; the service also has no uniqueness guard.
  - **Proposed fix:** Run the check whenever the dialog is open and the code is non-empty in both modes, and enforce the invariant in `CustomerService` as well.

### Dexie-to-Turso synchronization

- [ ] **P0-20 — Physical deletes do not propagate, and pulls can resurrect deleted rows.**
  - **Location:** `src/lib/services/repository.ts` — all `hardDelete()` methods, `CollectionService.remove()`, `DamageService.remove()`, `PurchaseReturnService.remove()`, and `SalesReturnService.remove()`; `src/lib/services/sync.ts`; `src/lib/db/dexie.ts`; `prisma/schema.prisma`.
  - **Root cause:** Rows are physically removed locally without an outbox/tombstone, so sync has nothing to push. Some services schedule only another entity, and the pull is upsert-only; server rows therefore return.
  - **Proposed fix:** Add a Dexie-versioned sync outbox and server-supported deletion tombstones. Push acknowledgements before purging local rows, apply server tombstones only to locally synced records, and prefer soft deletion for financial entities.

- [ ] **P0-21 — Manual “Sync Now” can start pulling while an earlier push is still running.**
  - **Location:** `src/lib/services/sync.ts` — `syncAllPending()` and `triggerSyncNow()`.
  - **Root cause:** Single-flight `syncAllPending()` returns immediately when another sync is active; `triggerSyncNow()` treats that as completion and begins pulling concurrently.
  - **Proposed fix:** Expose and await the current in-flight push promise and serialize push→pull globally. Update `lastPullAt` only after a successful sequenced pull.

- [ ] **P0-22 — A partial or empty pull can incorrectly mark a device initialized.**
  - **Location:** `src/lib/services/sync.ts` — `pullFromServer()`; `src/app/page.tsx` — boot fallback.
  - **Root cause:** A syntactically valid response writes `meta.seeded = true` even for partial schema failures or an authoritative empty server. The subsequent `seedIfEmpty()` sees that flag and returns, so the empty-server path can leave a blank first launch.
  - **Proposed fix:** Distinguish `complete`, `partial`, `empty`, and `offline` pull results. Set the seeded marker only after a complete pull or an explicit local-initialization decision; keep the boot state machine authoritative.

- [ ] **P0-23 — Device-local auto-increment IDs and document numbers are unsafe across devices.**
  - **Location:** `src/lib/db/dexie.ts`; `prisma/schema.prisma` — `localId @unique`; `src/lib/services/repository.ts` — `nextSku()`, `nextCustomerId()`, `nextInvoiceNo()`, and return-number generators; `src/lib/services/sync.ts`.
  - **Root cause:** Two devices can create local ID `1`, causing server identity collisions; independent max+1 generators can issue the same SKU, customer code, or invoice number.
  - **Proposed fix:** Introduce a UUID `sync_id` per business row as the server idempotency key, retain device-local IDs only locally, and allocate document numbers atomically using device prefixes or server sequences. Provide a backward-compatible mapping migration.

- [ ] **P0-28 — An edit made during an in-flight push can be marked synced without reaching the server.**
  - **Location:** `src/lib/services/sync.ts` — `syncAllPending()` and `markSynced()`.
  - **Root cause:** A batch snapshot is uploaded, and every returned ID is marked `isSynced = true` after the response without checking whether that row changed locally while the request was in flight. A newer local edit can then be overwritten by the next pull.
  - **Proposed fix:** Track a local revision/outbox operation per row and acknowledge only the exact version sent. If the row changed during upload, leave it pending for the next cycle.

- [ ] **P0-29 — Concurrent devices overwrite absolute stock balances.**
  - **Location:** `src/lib/services/repository.ts` — all `opening_stock_pcs` mutations; `src/lib/services/sync.ts` — whole-product push/pull.
  - **Root cause:** `opening_stock_pcs` is a mutable absolute balance. Two offline devices selling the same product can push different snapshots, and last-write-wins discards the other device’s stock movement.
  - **Proposed fix:** Move to an idempotent stock-movement/outbox model with UUID-identified sale, purchase, damage, return, and adjustment movements; derive balances transactionally and retain reconciliation as a diagnostic rather than the synchronization mechanism.

- [ ] **P0-30 — Boot-time repair jobs can race pulls and each other.**
  - **Location:** `src/app/page.tsx` — boot sequence, auto-dedup, and stock reconciliation.
  - **Root cause:** Background pulls are fire-and-forget while destructive dedup and stock reconciliation also start asynchronously. These jobs can read/write the same rows concurrently and schedule overlapping sync pushes.
  - **Proposed fix:** Use a serialized boot state machine: initialize/pull → snapshot/backup → non-destructive diagnostics → reviewed repair → synchronization. Remove automatic dedup and require confirmation for any stock-changing repair.

- [ ] **P0-31 — Master serial renumbering can collide with soft-deleted or remotely created codes.**
  - **Location:** `src/lib/services/repository.ts` — `ProductService.fixSerialNumbers()`, `CustomerService.fixSerialNumbers()`, and related generators.
  - **Root cause:** Active rows are renumbered from `001`/`CUST-0001` while soft-deleted rows retain the same codes; server display-code columns are not unique. Offline devices can also allocate the same sequence.
  - **Proposed fix:** Include/reserve tombstoned codes during renumbering, add collision-safe validation, and use the P0-23 device-aware document sequence strategy.

### Reports and returns

- [ ] **P0-24 — GST screens are management summaries, not filing-ready GSTR datasets.**
  - **Location:** `src/components/erp/modules/GstReports.tsx` — `Gstr1Report`, `Gstr2Report`, and `MonthlySummary`.
  - **Root cause:** GSTR-1 hardcodes HSN to `—`, has one row per invoice rather than HSN/rate breakup, lacks B2B/B2C and credit-note sections, and summary GST ignores return adjustments. Historical company attribution can also be lost when products are deleted or unavailable.
  - **Proposed fix:** Either relabel exports explicitly as management summaries or build filing-oriented datasets from line-level HSN, tax type, place of supply, and return/credit-note records with reconciliation totals and stable company snapshots.

- [ ] **P0-25 — Party Khata treats cash/UPI sales as outstanding receivables.**
  - **Location:** `src/components/erp/modules/PartyKhata.tsx` — ledger construction and `netClosing`.
  - **Root cause:** Every sale is added as a debit without a corresponding cash/UPI settlement entry, so its closing balance can disagree with `DuesService`, which counts only credit sales.
  - **Proposed fix:** For a receivables ledger, include credit sales only or add matching settlement entries for paid modes. Reconcile the displayed closing balance to `DuesService` in tests.

- [ ] **P0-26 — Route collection “Previous Due” subtracts cash/UPI bills from credit dues.**
  - **Location:** `src/components/erp/modules/RouteSheet.tsx` — `collectionSheetData`, `todayBillTotal`, and `prevDue`.
  - **Root cause:** `todayBillTotal` includes all payment modes, but `duesMap` includes only credit sales; subtracting the former from the latter understates previous due.
  - **Proposed fix:** Calculate previous due from bill-level outstanding balances or subtract only today’s credit-sale component, with separate display for cash/UPI collections.

- [ ] **P0-27 — Damage-return Credit Note numbering is computed but never applied.**
  - **Location:** `src/components/erp/modules/StockReturns.tsx` — `SalesReturnTab.save()`; `src/lib/services/repository.ts` — `SalesReturnService.create()` and `nextCreditNoteNo()`.
  - **Root cause:** The UI generates `returnNo`, but `...(returnNo ? {} : {})` is a no-op and `create()` generates its own regular SR number.
  - **Proposed fix:** Accept an explicit document number in a batch create API, use CN numbering for damage claims, and define whether a multi-line claim shares one CN or receives deterministic child references.

## P1 — 3-File Calculation Refactor Plan

- [ ] **P1-01 — Create `src/lib/calc/inventoryCalc.js` for pure integer base-unit inventory.**
  - **Design:** Export `toBasePcs`, `splitBasePcs`, `applyStockDelta`, and `computeStockRollforward`. Include business presets such as `PETI_PCS = 144` and `BAG_PCS = 12`, plus `CHAIN_PCS = 10`, only as presets/fallbacks; the product’s configured `conversion_factor` remains authoritative. Quantities, deltas, opening/closing stock, damages, and returns must use signed integers. Loose Kg/Gm quantities use a fixed-scale integer representation rather than binary fractions.
  - **Integration:** Replace quantity/roll-forward math in `Inventory.tsx`, `SalesBill.tsx`, `PurchaseEntry.tsx`, `Damages.tsx`, `StockReturns.tsx`, and `repository.ts`. Handle negative splits symmetrically and prove `opening + receipts − issues = closing`.

- [ ] **P1-02 — Create `src/lib/calc/unitRateCalc.js` using `big.js` for rate math.**
  - **Design:** Export Big-based helpers for outer→piece purchase rate, piece→outer selling rate, margin, and rate-to-paise conversion. Accept decimal strings, set explicit precision/rounding, and convert to integer paise exactly once at the billing boundary; do not use Big for inventory quantities or persist raw Big objects.
  - **Integration:** Replace rate calculations in `repository.ts`, `ProductMaster.tsx`, `PurchaseEntry.tsx`, `SalesBill.tsx`, `Inventory.tsx`, `RateList.tsx`, and return/damage valuation. Approval includes adding the `big.js` dependency.

- [ ] **P1-03 — Create `src/lib/calc/billingCalc.js` using Dinero.js in integer paise.**
  - **Design:** Export pure `calculateLine`, `calculateBill`, `calculateGstSplit`, `allocateDiscount`, and `calculateProfit` helpers. Use integer minor units and GST basis points, deterministic CGST/SGST odd-paise allocation, largest-remainder discount allocation, and discount-aware profit. Return a backward-compatible rupee-field adapter for existing Dexie/Prisma columns.
  - **Integration:** Make sales, purchases, edits, GST reports, product-wise reports, and return/credit-note calculations consume the same line/header results. Approval includes adding Dinero.js and its currency metadata dependency.

- [ ] **P1-04 — Roll out behind a shadow-calculation comparison.**
  - **Location:** All calculation consumers listed above.
  - **Proposed fix:** Run old and new engines side by side on fixtures or anonymized local data, log differences without changing saved data, and enable the new engine only after invoice, stock, GST, and report parity is reviewed. Keep the adapter reversible for one release.

- [ ] **P1-05 — Add calculation and workflow regression coverage.**
  - **Proposed fix:** Add a test runner and fixtures for `144 Pcs/Peti`, `12 Pcs/Bag`, product-specific conversion factors, chain `10`, mixed outer/loose quantities, negative stock, store versus godown damage, repeated sale edits/restores, odd-paise GST, flat/percentage discounts, returns, and multi-company invoices. Assert invoice, inventory, profit, and GST reconciliation identities.

## P2 — UI Design, Alignment & Responsive Glitches

- [ ] **P2-01 — Wide ERP tables need a deliberate small-screen layout.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx`, `Inventory.tsx`, `SalesLedger.tsx`, `PurchaseEntry.tsx`, `GstReports.tsx`, `Collections.tsx`, and `ProductWiseSales.tsx`.
  - **Root cause:** Ten-to-thirteen-column tables rely primarily on horizontal scrolling, with fixed input widths and no mobile column prioritization.
  - **Proposed fix:** Add compact/card row layouts or priority-column presets, sticky identifiers/actions, visible scroll affordances, and usable touch targets while preserving dense desktop mode.

- [ ] **P2-02 — Numeric alignment and formatting are inconsistent across reports.**
  - **Location:** Table headers/cells throughout `src/components/erp/modules/**`.
  - **Root cause:** Some numeric columns are right-aligned while others inherit left alignment; proportional figures and currency values can shift visually between rows.
  - **Proposed fix:** Standardize numeric headers/cells to right alignment with `tabular-nums`, `whitespace-nowrap`, consistent decimal precision, and aligned totals/footer rows.

- [ ] **P2-03 — Global typography creates conflicting density and readability.**
  - **Location:** `src/app/globals.css` — `html { font-size: 20px; }`; numerous `text-[9px]`/`text-[10px]` usages in `src/components/erp/**`.
  - **Root cause:** A 20px rem base enlarges some content while fixed pixel micro-text remains extremely small, producing inconsistent hierarchy and oversized dialogs/tables.
  - **Proposed fix:** Define an approved type/density scale using rem-based tokens, set minimum readable table/helper sizes, and test at desktop, tablet, and mobile widths.

- [ ] **P2-04 — Several reports flash empty/zero states instead of loading or error states.**
  - **Location:** `src/components/erp/modules/GstReports.tsx`, `ProductWiseSales.tsx`, `BrandWiseDamageClaim.tsx`, `GodownPickList.tsx`, `RouteSheet.tsx`, and `Dashboard.tsx`; hooks in `src/lib/hooks/use-erp.ts`.
  - **Root cause:** `undefined` live-query results are converted with `?? []`, making loading indistinguishable from a valid empty dataset; rejected queries have no error presentation.
  - **Proposed fix:** Use a shared query-state wrapper for loading, empty, and error states, with skeletons and retry messaging instead of premature “No sales/records” screens.

- [ ] **P2-05 — Recycle Bin loads data through a misused state initializer and has no failure state.**
  - **Location:** `src/components/erp/modules/RecycleBin.tsx` — `DeletedProducts`, `DeletedCustomers`, `DeletedSales`, and `DeletedPurchases`.
  - **Root cause:** Async loading is placed inside `useState(() => …)`; lifecycle behavior is unclear and rejected promises can leave the UI stuck without an error.
  - **Proposed fix:** Use `useEffect` or live queries with explicit loading/error/empty states and refresh after restore/delete operations.

- [ ] **P2-06 — Keyboard and accessibility behavior is incomplete in custom dialogs and comboboxes.**
  - **Location:** `src/components/erp/Combobox.tsx`; `src/components/erp/modules/Collections.tsx` — `CustomerHistory`; `PurchaseEntry.tsx` — custom edit overlay; `SalesLedger.tsx` — printable modal and double-click rows; `BrandWiseDamageClaim.tsx` — clickable rows; `SyncStatusBadge.tsx` — retry control.
  - **Root cause:** Several custom overlays lack managed focus/Escape behavior, labels are not programmatically associated, icon-only controls often rely only on `title`, and clickable rows/divs are not keyboard operable.
  - **Proposed fix:** Standardize on accessible Dialog primitives, labelled controls, `aria-label`s, visible focus states, logical tab order, Enter/Space activation, and a documented POS keyboard map that does not conflict with save shortcuts.

- [ ] **P2-07 — Command Palette searches only the first six customers/products.**
  - **Location:** `src/components/erp/CommandPalette.tsx` — `custList` and `prodList`.
  - **Root cause:** Arrays are sliced before cmdk filtering, so records after index five are unsearchable.
  - **Proposed fix:** Filter the full dataset first and limit rendered matches afterward, with a “show more” action for large result sets.

- [ ] **P2-08 — Excluding an invoice in Godown Pick List makes it impossible to re-include from the visible list.**
  - **Location:** `src/components/erp/modules/GodownPickList.tsx` — `includedSales` and invoice checkbox list.
  - **Root cause:** Unchecked invoices are removed from the collection used to render the checkboxes, and visible rows are always computed as not excluded.
  - **Proposed fix:** Render all filtered invoices with checked/unchecked state and derive included totals separately; add select-all/reset controls.

- [ ] **P2-09 — “Auto-Fill Routes” is effectively a no-op and confirmations/error handling are inconsistent.**
  - **Location:** `src/components/erp/modules/CustomerMaster.tsx` — `autoFillRoutes()` and `remove()`; similar flows in `Damages.tsx`, `StockReturns.tsx`, `Collections.tsx`, `RecycleBin.tsx`, and `Settings.tsx`.
  - **Root cause:** `route` falls back to `route_area`, so `!route` is false precisely for customers the action intends to fill. Several modules still use blocking `confirm()`, and some destructive handlers lack `try/catch`.
  - **Proposed fix:** Test the raw `route` field only, preview affected customers before writing, and standardize confirmation and success/error feedback through `useConfirm()` and toast/error states.

- [ ] **P2-10 — Print branding and paper-size settings are fragmented.**
  - **Location:** `src/components/erp/modules/SalesBill.tsx` — `PrintableInvoice`; `src/lib/print/printUtils.ts`; `src/components/erp/PrintableDSR.tsx`; `src/components/erp/modules/Settings.tsx`.
  - **Root cause:** Invoice components accept settings but print hardcoded store/bank constants; DSR and invoice share `matri.invoice.paperSize` despite supporting different enum values.
  - **Proposed fix:** Pass settings into every print builder, centralize branding/bank fields, and use separate DSR/invoice storage keys with explicit legacy-value mapping.

- [ ] **P2-11 — Ledger filters and explanatory copy do not match current behavior.**
  - **Location:** `src/components/erp/modules/SalesLedger.tsx`; `src/components/erp/modules/SaleEditDialog.tsx`.
  - **Root cause:** Mode filters omit UPI although sales support it, and the delete confirmation says stock is not restored although `SaleService.remove()` currently restores it.
  - **Proposed fix:** Add UPI consistently to filters/edit controls and correct deletion/restoration wording to match actual behavior.

- [ ] **P2-12 — Print HTML interpolation is not consistently escaped.**
  - **Location:** `src/components/erp/modules/RouteSheet.tsx` — `buildLoadSheetHtml()` and `buildCollectionSheetHtml()`; `PartyKhata.tsx` — `buildKhataHtml()`; `src/lib/print/printUtils.ts`.
  - **Root cause:** Customer, invoice, and reference strings are interpolated directly into printable HTML, allowing special characters to break layout or inject markup.
  - **Proposed fix:** Route every interpolated value through a shared HTML escaper and add tests containing `&`, `<`, quotes, and long party names.

- [ ] **P2-13 — Direct iframe printing needs idempotent cleanup.**
  - **Location:** `src/lib/print/printUtils.ts` — `printInvoiceInIframe()`.
  - **Root cause:** Both `afterprint` and the fallback timer can invoke cleanup/`onDone`, and the fallback is not cancelled after normal completion.
  - **Proposed fix:** Guard cleanup so it runs exactly once, clear all timers/listeners, and add an error path for iframe/document/print failures.

---

**Approval gate:** This plan is waiting for your review. No implementation will begin until you explicitly mark the approved items with `[x]` or provide the approved P0/P1/P2 item IDs.
