'use client'

// ============================================================================
// SalesBill — UNIVERSAL 100% EDITABLE BILL (Live POS + Saved-Invoice Edit)
// ----------------------------------------------------------------------------
// Single unified billing interface where EVERY field on the bill is fully
// editable BEFORE saving AND when editing any existing saved invoice from
// SalesLedger.tsx.
//
// Modes:
//   • Live POS (default)         — operator bills a new customer
//   • Edit Saved Invoice         — pass `editSaleId` prop; the complete bill
//                                  (custom items, edited rates, GST overrides,
//                                  discount, customer, date, payment mode) is
//                                  loaded into the same form. Saving calls
//                                  SaleService.update() which atomically
//                                  reverses old stock and applies new stock
//                                  (signed arithmetic, no Math.max(0,...)).
//
// Inline-editable Cart Rows:
//   • Item Name           — editable for custom/unlisted items; editable
//                           override for Product Master items
//   • Peti / Carton       — for packaged products: peti × conversion_factor
//   • Chain               — for packaged products: chain × 10 (Indian FMCG
//                           standard chain = 10 loose pcs)
//   • Loose Pcs           — for packaged products: loose_pcs added directly
//   • Selling Rate / Pcs  — editable both in the entry bar and inside every
//                           cart row; "Edited" badge with 1-click reset to
//                           Product Master rate (does NOT mutate Product Master)
//   • GST %               — 0 / 5 / 12 / 18 dropdown per row
//
// Editing any value immediately recalculates row Taxable Subtotal, GST Amount,
// Line Total, Profit / Loss ((sellingRate - purchaseRate) * totalPcs), and
// invoice grand totals.
//
// Editable Bill Header & Totals:
//   • Customer            — registered party Combobox OR walk-in / custom party
//                           name (free text via the "Walk-in / Custom Party"
//                           toggle)
//   • Invoice Date
//   • Payment Mode        — Cash / UPI / Credit (Due)
//   • Bill Discount       — ₹ or % (flat discount applied after GST)
//   • Amount Received     — defaults to grand total for Cash/UPI; 0 for Credit
//
// Ad-Hoc / Unlisted Product Billing:
//   • "+ Custom / Unlisted Item" button next to the product search input
//   • Inline "Add '<query>' as Custom Item" option when search returns 0 matches
//   • Custom items have NO product_id (SaleItem.product_id is nullable in
//     Dexie + Prisma). SaleService skips stock mutations cleanly for these.
//   • Optional "Also save to Product Master" checkbox on the custom item form
// ============================================================================

import { useState, useMemo, useEffect, useRef } from 'react'
import { useProducts, useCustomers, useSettings } from '@/lib/hooks/use-erp'
import {
  SaleService,
  CustomerService,
  ProductService,
  getPurchaseRatePerPiece,
  getSellingRatePerPiece,
  getProfitPerPiece,
  type SaleDraft,
  type SaleDraftItem,
} from '@/lib/services/repository'
import {
  buildInvoiceHtml,
  buildPrintCss,
  printInvoiceInIframe,
  type PrintFormat,
} from '@/lib/print/printUtils'
import { downloadInvoicePdf } from '@/lib/print/downloadPdf'
import {
  formatINR,
  formatNumber,
  amountToWords,
  todayISO,
  formatDate,
  round2,
  toBaseGrams,
  calcGramAmount,
} from '@/lib/utils/format'
import Decimal from 'decimal.js'
import { PageHeader } from '@/components/erp/EmptyState'
import { Combobox } from '@/components/erp/Combobox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import {
  Plus,
  Trash2,
  Printer,
  Receipt,
  Save,
  RotateCcw,
  X,
  FileDown,
  AlertTriangle,
  PackagePlus,
  RotateCcw as ResetIcon,
  User,
  Pencil,
} from 'lucide-react'
import type { Product, Sale, Customer } from '@/lib/db/dexie'
import { useEnterNavigation } from '@/hooks/use-enter-navigation'

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

const GST_OPTIONS = [0, 5, 12, 18]

// Hardcoded Indian FMCG chain conversion: 1 chain = 10 loose pcs.
// (Standard "strip" size in Indian FMCG distribution — matches Too Yumm,
// Manpasand, etc. The product's outer conversion_factor is the source of
// truth for peti/carton; chain is always 10 loose.)
const CHAIN_CONVERSION = 10

// Billing units available for loose products at POS.
const LOOSE_BILLING_UNITS = ['Kg', 'Gm']

// ----------------------------------------------------------------------------
// Cart line shape
// ----------------------------------------------------------------------------

interface CartLine {
  uid: string
  // For Product Master items: the resolved Product. For custom/unlisted items
  // (no product link): null.
  product: Product | null
  // For custom items: the typed item name. For Product items: an editable
  // name override (defaults to product.name but the operator can edit it
  // inline — useful for "Atta 5kg ( festive pack )" style notes).
  itemName: string
  // For custom items only: optional brand/company. For Product items, the
  // company_name from the Product is used (display-only, not editable here).
  customCompany?: string
  // For packaged products: Peti / Carton count, Chain count, Loose Pcs count.
  // totalPcs = peti * conversion_factor + chain * 10 + loose_pcs
  // For loose products: not used (qtyPcs is the only value).
  peti: number
  chain: number
  loosePcs: number
  // For loose products: the user-entered qty in billingUnit (Kg or Gm).
  // For packaged products: derived from peti/chain/loosePcs (read-only in UI).
  qtyPcs: number
  billingUnit?: string
  // Selling rate per piece (editable). Defaults to product's selling rate or
  // the user-typed value for custom items. Tracked via `rateEdited` so the UI
  // can show an "Edited" badge with a 1-click reset to Product Master rate.
  rate: number
  rateEdited: boolean
  // Per-line GST override (defaults to product's gst_percent or 0 for custom).
  gstPercent: number
  // HSN code (editable, defaults to product's hsn_code or empty for custom).
  hsnCode: string
  // Purchase rate snapshot (for profit calc). For custom items, 0 (so profit =
  // rate * qty, treated as 100% margin since cost is unknown).
  purchaseRate: number
}

// ----------------------------------------------------------------------------
// Loose-product unit conversion helpers (Kg ↔ Gm)
// ----------------------------------------------------------------------------

function toBaseUnit(qty: number, billingUnit: string, baseUnit: string): number {
  if (billingUnit === baseUnit) return qty
  if (billingUnit === 'Gm' && baseUnit === 'Kg') return qty / 1000
  if (billingUnit === 'Kg' && baseUnit === 'Gm') return qty * 1000
  return qty
}

function toDisplayUnit(baseQty: number, displayUnit: string, baseUnit: string): number {
  if (displayUnit === baseUnit) return baseQty
  if (displayUnit === 'Gm' && baseUnit === 'Kg') return baseQty * 1000
  if (displayUnit === 'Kg' && baseUnit === 'Gm') return baseQty / 1000
  return baseQty
}

// Generate a stable uid for new cart lines.
function newUid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

// ----------------------------------------------------------------------------
// Component props
// ----------------------------------------------------------------------------

export interface SalesBillProps {
  // When set, the bill is loaded in EDIT mode — SaleService.get(editSaleId)
  // populates the form, and saving calls SaleService.update() instead of create().
  editSaleId?: number | null
  // Called after a successful update in edit mode — typically the parent
  // (page.tsx) navigates back to the Sales Ledger.
  onEditDone?: () => void
}

export function SalesBill({ editSaleId, onEditDone }: SalesBillProps = {}) {
  const products = useProducts()
  const customers = useCustomers()
  const settings = useSettings()
  const { toast } = useToast()

  // ---- Enter-key navigation + Ctrl+Enter save ----
  // Enter advances focus through the billing fields; Ctrl+Enter (or Cmd+Enter)
  // saves + prints from anywhere. The hook is scoped to the form via the
  // data-enter-scope attribute on the wrapper div below.
  //
  // STALE-CLOSURE FIX: the window keydown listener below used to capture the
  // FIRST-render saveAndPrint (deps []), so a Ctrl+Enter hours later saved a
  // bill built from STALE state (empty cart, old invoice_no) — one of the
  // root causes of ghost/duplicate bills. saveAndPrintRef now always points
  // at the latest render's function, so the listener never goes stale.
  const saveAndPrintRef = useRef<((opts?: { allowDuplicate?: boolean }) => Promise<void>) | null>(null)
  const { onKeyDown: onEnterKeyDown } = useEnterNavigation({
    onSubmit: () => { void saveAndPrintRef.current?.() },
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        void saveAndPrintRef.current?.()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ---- Header state ----
  const [invoiceNo, setInvoiceNo] = useState('')
  const [date, setDate] = useState(todayISO())
  const [customerId, setCustomerId] = useState<string>('')
  // Walk-in / Custom Party toggle. When true, the Customer combobox is hidden
  // and a free-text "Party Name" input is shown instead. On save, we resolve
  // to the singleton "Walk-in Customer" record via CustomerService.findOrCreateWalkIn().
  const [walkInMode, setWalkInMode] = useState(false)
  const [walkInName, setWalkInName] = useState('')
  const [walkInPhone, setWalkInPhone] = useState('')
  const [paymentMode, setPaymentMode] = useState<'Cash' | 'Credit' | 'UPI'>('Cash')
  const [cart, setCart] = useState<CartLine[]>([])

  // ---- Discount state (₹ or %) ----
  const [discountMode, setDiscountMode] = useState<'₹' | '%'>('₹')
  const [discountValue, setDiscountValue] = useState<number>(0)

  // ---- Amount Received ----
  // Defaults to grand total for Cash/UPI; 0 for Credit. The user can override
  // (e.g. ₹100 received against a ₹120 bill → ₹20 due recorded as a partial
  // payment). Tracked separately so the SaleService can honor it via
  // draft.paid_amount.
  const [amountReceived, setAmountReceived] = useState<number>(0)
  const [amountReceivedTouched, setAmountReceivedTouched] = useState(false)

  // ---- GST control (global Apply switch + per-line overrides) ----
  // applyGst=false → CGST & SGST = 0 globally (overrides per-line gstPercent)
  // applyGst=true  → each line's gstPercent is used (the per-row dropdown)
  const [applyGst, setApplyGst] = useState(true)

  // ---- Custom item form (collapsible) ----
  const [customFormOpen, setCustomFormOpen] = useState(false)
  const [customName, setCustomName] = useState('')
  const [customCompany, setCustomCompany] = useState('')
  const [customQty, setCustomQty] = useState<number>(1)
  const [customRate, setCustomRate] = useState<number>(0)
  const [customGst, setCustomGst] = useState<number>(0)
  const [customSaveToMaster, setCustomSaveToMaster] = useState(false)

  // ---- Save / print state ----
  const [lastSavedSale, setLastSavedSale] = useState<
    | { sale: Sale; items: SaleDraftItem[] }
    | null
  >(null)
  const [printOpen, setPrintOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadingEdit, setLoadingEdit] = useState(false)

  // ---- Edit-mode: original item qty tracking for stock-cap correction ----
  // When a saved sale is loaded for editing, each line's original
  // `quantity_pcs` is stored here keyed by the cart line's `uid`. The
  // effective available stock for a catalog item in edit mode is:
  //   `currentProductStock + originalItemQty`
  // because the original sale already deducted `originalItemQty` from the
  // product's `opening_stock_pcs`. Without this correction, the user
  // couldn't increase the qty beyond the already-reduced stock — the input
  // would appear "locked" at the original value.
  const [originalItemQtys, setOriginalItemQtys] = useState<Map<string, number>>(new Map())

  const isEditMode = editSaleId != null

  // ----------------------------------------------------------------------------
  // Generate next invoice number on load (Live POS mode only)
  // ----------------------------------------------------------------------------
  useEffect(() => {
    if (isEditMode) return // edit mode preserves the existing invoice_no
    if (!invoiceNo) {
      ;(async () => {
        const next = await SaleService.nextInvoiceNo(settings?.invoice_prefix || 'INV')
        setInvoiceNo(next)
      })()
    }
  }, [settings, invoiceNo, isEditMode])

  // ----------------------------------------------------------------------------
  // EDIT MODE — load the saved sale + items into the form
  // ----------------------------------------------------------------------------
  useEffect(() => {
    if (!isEditMode || editSaleId == null) return
    let cancelled = false
    setLoadingEdit(true)
    ;(async () => {
      try {
        const detail = await SaleService.get(editSaleId)
        if (cancelled || !detail) return
        const { sale, items } = detail
        setInvoiceNo(sale.invoice_no)
        setDate(sale.date)
        setPaymentMode(sale.payment_mode)
        setCustomerId(String(sale.customer_id))
        // Walk-in mode auto-detected: if the sale's customer is the WALK-IN
        // sentinel, switch to walk-in mode and populate the party name field
        // with the sale's customer_name snapshot.
        const cust = (customers ?? []).find((c) => String(c.id) === String(sale.customer_id))
        if (cust && (cust.customer_id ?? '').trim().toUpperCase() === 'WALK-IN') {
          setWalkInMode(true)
          setWalkInName(sale.customer_name)
          setWalkInPhone(cust.phone || '')
        } else {
          setWalkInMode(false)
          setWalkInName('')
          setWalkInPhone('')
        }
        // Reconstruct cart from sale_items.
        const newCart: CartLine[] = []
        for (const it of items) {
          const prod = it.product_id != null
            ? (products ?? []).find((p) => String(p.id) === String(it.product_id)) ?? null
            : null
          const masterRate = prod ? getSellingRatePerPiece(prod) : it.rate
          const masterGst = prod ? prod.gst_percent : 0
          if (prod && prod.is_loose) {
            // Loose product — qtyPcs + billingUnit
            newCart.push({
              uid: newUid(),
              product: prod,
              itemName: it.product_name || prod.name,
              peti: 0,
              chain: 0,
              loosePcs: 0,
              qtyPcs: it.quantity_pcs,
              billingUnit: prod.base_unit || 'Kg',
              rate: it.rate,
              rateEdited: Math.abs(it.rate - masterRate) > 0.0001,
              gstPercent: it.gst_percent,
              hsnCode: it.hsn_code || prod.hsn_code,
              purchaseRate: prod ? getPurchaseRatePerPiece(prod) : 0,
            })
          } else if (prod) {
            // Packaged product — decompose it.quantity_pcs into peti/chain/loose
            const cf = prod.conversion_factor || 1
            const peti = Math.floor(it.quantity_pcs / cf)
            const remainderAfterPeti = it.quantity_pcs - peti * cf
            const chain = Math.floor(remainderAfterPeti / CHAIN_CONVERSION)
            const loose = remainderAfterPeti - chain * CHAIN_CONVERSION
            newCart.push({
              uid: newUid(),
              product: prod,
              itemName: it.product_name || prod.name,
              peti,
              chain,
              loosePcs: loose,
              qtyPcs: it.quantity_pcs,
              rate: it.rate,
              rateEdited: Math.abs(it.rate - masterRate) > 0.0001,
              gstPercent: it.gst_percent,
              hsnCode: it.hsn_code || prod.hsn_code,
              purchaseRate: getPurchaseRatePerPiece(prod),
            })
          } else {
            // Custom / unlisted item (no product_id)
            newCart.push({
              uid: newUid(),
              product: null,
              itemName: it.product_name,
              customCompany: '',
              peti: 0,
              chain: 0,
              loosePcs: it.quantity_pcs,
              qtyPcs: it.quantity_pcs,
              rate: it.rate,
              rateEdited: false,
              gstPercent: it.gst_percent,
              hsnCode: it.hsn_code,
              purchaseRate: 0,
            })
          }
        }
        setCart(newCart)
        // ---- Populate the original-qty map for stock-cap correction ----
        // Each cart line's uid maps to the original sale_item's quantity_pcs.
        // Used in the render to compute effective available stock as:
        //   currentProductStock + originalItemQty
        // so the user can freely increase/decrease qty in edit mode without
        // the input appearing locked at the original value.
        const origMap = new Map<string, number>()
        for (const line of newCart) {
          const origItem = items.find(
            (it) =>
              (it.product_id != null &&
                line.product != null &&
                String(it.product_id) === String(line.product.id)) ||
              (it.product_id == null &&
                line.product == null &&
                it.product_name === line.itemName)
          )
          origMap.set(line.uid, origItem?.quantity_pcs ?? 0)
        }
        setOriginalItemQtys(origMap)
        // Auto-detect GST applied: if every line had gst_percent = 0, turn the
        // global Apply GST switch off.
        const anyGst = items.some((it) => it.gst_percent > 0)
        setApplyGst(anyGst)
        // Restore discount + amount received
        setDiscountValue(sale.discount_amount || 0)
        setDiscountMode('₹')
        setAmountReceived(sale.paid_amount ?? 0)
        setAmountReceivedTouched(true)
      } catch (e) {
        toast({
          title: 'Failed to load invoice for edit',
          description: String(e),
          variant: 'destructive',
        })
      } finally {
        if (!cancelled) setLoadingEdit(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [editSaleId, isEditMode])

  // ----------------------------------------------------------------------------
  // Customer lookup
  // ----------------------------------------------------------------------------
  const customer = (customers ?? []).find((c) => String(c.id) === customerId)

  // ----------------------------------------------------------------------------
  // Per-item live computation — uses Decimal (ROUND_HALF_UP, 2dp) for all
  // currency math so line gross, GST split, total, and profit are exact.
  // For loose products billed in Gm, the line amount is computed via
  // calcGramAmount(kgRate, grams) which converts Gm → Kg via Decimal division
  // (1 Kg = 1000 Gm, no float drift).
  const computedItems: SaleDraftItem[] = useMemo(() => {
    return cart.map((line) => {
      const p = line.product
      const purchaseRatePerPiece = p ? getPurchaseRatePerPiece(p) : 0
      // Loose: convert billingUnit qty → base_unit qty. Packaged: qtyPcs is
      // already in base_unit (Pcs), no conversion needed.
      // NaN-tolerant: while typing, qtyPcs can briefly be NaN (when the user
      // clears the input). Treat NaN as 0 in all live calculations.
      const rawQty =
        p && p.is_loose && line.billingUnit
          ? toBaseUnit(line.qtyPcs, line.billingUnit, p.base_unit)
          : line.qtyPcs
      const effectiveQty = isNaN(rawQty) ? 0 : rawQty

      // ---- Exact line amount via Decimal ----
      // For loose products billed in Gm, the rate is per Kg and the qty is
      // in Kg (after toBaseUnit conversion). Decimal multiply keeps it exact:
      // ₹200 × 0.5 = ₹100.00 (not ₹100.00000000000001).
      const taxable = round2(new Decimal(line.rate).times(effectiveQty))

      // GST resolution per line: when global Apply GST is off, force 0.
      // Otherwise use the per-row override (line.gstPercent).
      const lineGstPercent = applyGst ? line.gstPercent : 0
      const cgst = round2(
        new Decimal(taxable).times(lineGstPercent / 2).div(100)
      )
      const sgst = round2(
        new Decimal(taxable).times(lineGstPercent / 2).div(100)
      )
      const total = round2(
        new Decimal(taxable).plus(cgst).plus(sgst)
      )
      const itemProfit = round2(
        new Decimal(line.rate).minus(purchaseRatePerPiece).times(effectiveQty)
      )
      const margin = total > 0
        ? new Decimal(itemProfit).div(total).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
        : 0
      return {
        product_id: p && p.id != null ? p.id : null,
        product_name: line.itemName,
        product_sku: p ? p.sku : '',
        hsn_code: line.hsnCode,
        quantity_pcs: effectiveQty,
        rate: line.rate,
        gst_percent: lineGstPercent,
        taxable_amount: taxable,
        cgst,
        sgst,
        total,
        purchase_rate: purchaseRatePerPiece,
        item_profit: itemProfit,
        item_margin_percent: margin,
      }
    })
  }, [cart, applyGst])

  // ----------------------------------------------------------------------------
  // Totals (with discount applied after GST) — all via Decimal
  // ----------------------------------------------------------------------------
  // Zero-drift bill-level math: subtotal, CGST, SGST, profit, discount,
  // grand total, and margin are all accumulated/computed using Decimal
  // (ROUND_HALF_UP, 2dp) so 100+ line items summed in native JS float
  // never produces ₹0.01 reconciliation gaps.
  const totals = useMemo(() => {
    let subtotalAcc = new Decimal(0)
    let cgstAcc = new Decimal(0)
    let sgstAcc = new Decimal(0)
    let profitAcc = new Decimal(0)
    let qtyAcc = 0
    for (const i of computedItems) {
      subtotalAcc = subtotalAcc.plus(i.taxable_amount)
      cgstAcc = cgstAcc.plus(i.cgst)
      sgstAcc = sgstAcc.plus(i.sgst)
      profitAcc = profitAcc.plus(i.item_profit)
      qtyAcc += i.quantity_pcs
    }
    const subtotal = round2(subtotalAcc)
    const cgst = round2(cgstAcc)
    const sgst = round2(sgstAcc)
    const profit = round2(profitAcc)
    const preDiscountTotal = round2(subtotalAcc.plus(cgstAcc).plus(sgstAcc))
    // Discount: ₹ mode = flat amount; % mode = percent of pre-discount total.
    // Computed via Decimal so ₹120.00 × 5% = ₹6.00 (not ₹5.999999999999999).
    const discountAmount =
      discountMode === '%'
        ? round2(new Decimal(preDiscountTotal).times(Number(discountValue) || 0).div(100))
        : round2(new Decimal(Number(discountValue) || 0))
    // Grand total = max(0, preDiscountTotal − discountAmount) via Decimal.
    const grandTotal = Decimal.max(
      0,
      new Decimal(preDiscountTotal).minus(discountAmount)
    ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
    const margin = grandTotal > 0
      ? new Decimal(profit).div(grandTotal).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
      : 0
    return {
      subtotal,
      cgst,
      sgst,
      preDiscountTotal,
      discountAmount,
      total: grandTotal,
      profit,
      margin,
      qty: qtyAcc,
    }
  }, [computedItems, discountMode, discountValue])

  // Auto-sync Amount Received to grand total when not touched (Cash/UPI only)
  useEffect(() => {
    if (!amountReceivedTouched) {
      if (paymentMode === 'Cash' || paymentMode === 'UPI') {
        setAmountReceived(totals.total)
      } else {
        setAmountReceived(0)
      }
    }
  }, [totals.total, paymentMode, amountReceivedTouched])

  // ----------------------------------------------------------------------------
  // Cart operations
  // ----------------------------------------------------------------------------

  const addProductToCart = (productId: string) => {
    const prod = (products ?? []).find((p) => String(p.id) === productId)
    if (!prod) return
    const prodIdStr = String(prod.id)
    setCart((prev) => {
      const existing = prev.find((l) => l.product && String(l.product.id) === prodIdStr)
      if (existing) {
        // Increment loose_pcs by 1 if the same product is added again
        if (existing.product!.is_loose) {
          return prev.map((l) =>
            l.uid === existing.uid ? { ...l, qtyPcs: l.qtyPcs + 1 } : l
          )
        }
        return prev.map((l) =>
          l.uid === existing.uid ? { ...l, loosePcs: l.loosePcs + 1 } : l
        )
      }
      // New line — packaged products start with 1 peti (typical POS flow);
      // loose products start with 1 (Kg or Gm).
      if (prod.is_loose) {
        return [
          ...prev,
          {
            uid: newUid(),
            product: prod,
            itemName: prod.name,
            peti: 0,
            chain: 0,
            loosePcs: 0,
            qtyPcs: 1,
            billingUnit: prod.base_unit || 'Kg',
            rate: getSellingRatePerPiece(prod),
            rateEdited: false,
            gstPercent: prod.gst_percent,
            hsnCode: prod.hsn_code,
            purchaseRate: getPurchaseRatePerPiece(prod),
          },
        ]
      }
      // Packaged — start with 1 Peti (operator can switch to loose if needed)
      const cf = prod.conversion_factor || 1
      return [
        ...prev,
        {
          uid: newUid(),
          product: prod,
          itemName: prod.name,
          peti: 1,
          chain: 0,
          loosePcs: 0,
          qtyPcs: cf,
          rate: getSellingRatePerPiece(prod),
          rateEdited: false,
          gstPercent: prod.gst_percent,
          hsnCode: prod.hsn_code,
          purchaseRate: getPurchaseRatePerPiece(prod),
        },
      ]
    })
  }

  // Update peti/chain/loose for a packaged line (or custom item). Recomputes
  // qtyPcs. For custom items (product = null), conversion_factor is treated
  // as 1 so qtyPcs = loosePcs directly.
  //
  // The value is NOT clamped with Math.max(0, ...) here — the input's `min={0}`
  // attribute + the `onBlur` normalization below handle negative/empty values.
  // Clamping inside onChange would cause the "type a minus sign then a number"
  // flow to snap to 0 immediately, which feels like the input is locked.
  const updatePackagedQty = (
    uid: string,
    field: 'peti' | 'chain' | 'loosePcs',
    value: number
  ) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid) return l
        // Loose products don't use peti/chain/loose — they use updateLooseQty.
        if (l.product && l.product.is_loose) return l
        // Custom items (product = null) and packaged items both flow through
        // here. Custom items use cf = 1 (no peti conversion) so qtyPcs =
        // loosePcs. Packaged items use the product's conversion_factor.
        const cf = l.product ? (l.product.conversion_factor || 1) : 1
        // Allow NaN (from empty input) to pass through as 0 in the computation
        // so the user can clear the field and type a new value without the
        // state snapping to 0 mid-keystroke.
        const safeValue = isNaN(value) ? 0 : Math.max(0, value)
        const next: CartLine = { ...l, [field]: safeValue }
        next.qtyPcs =
          next.peti * cf + next.chain * CHAIN_CONVERSION + next.loosePcs
        return next
      })
    )
  }

  // Normalize qty on blur — if the input is empty or negative, snap to 0.
  // This prevents stale NaN/empty values from lingering in the cart state
  // after the user clicks away from the field.
  const normalizeQtyOnBlur = (uid: string) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid) return l
        const safePeti = isNaN(l.peti) || l.peti < 0 ? 0 : l.peti
        const safeChain = isNaN(l.chain) || l.chain < 0 ? 0 : l.chain
        const safeLoose = isNaN(l.loosePcs) || l.loosePcs < 0 ? 0 : l.loosePcs
        if (safePeti === l.peti && safeChain === l.chain && safeLoose === l.loosePcs) {
          return l
        }
        const cf = l.product ? (l.product.conversion_factor || 1) : 1
        return {
          ...l,
          peti: safePeti,
          chain: safeChain,
          loosePcs: safeLoose,
          qtyPcs: safePeti * cf + safeChain * CHAIN_CONVERSION + safeLoose,
        }
      })
    )
  }

  // Update loose qty directly (with billingUnit conversion to base).
  // Same NaN-tolerant pattern as updatePackagedQty.
  const updateLooseQty = (uid: string, qty: number) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid) return l
        const safeQty = isNaN(qty) ? 0 : Math.max(0, qty)
        return { ...l, qtyPcs: safeQty }
      })
    )
  }

  // Normalize loose qty on blur.
  const normalizeLooseQtyOnBlur = (uid: string) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid) return l
        const safeQty = isNaN(l.qtyPcs) || l.qtyPcs < 0 ? 0 : l.qtyPcs
        if (safeQty === l.qtyPcs) return l
        return { ...l, qtyPcs: safeQty }
      })
    )
  }

  // Switch the billing unit for a loose-product line. Converts the existing
  // qty so the displayed value stays consistent.
  const updateBillingUnit = (uid: string, newUnit: string) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid || !l.product || !l.product.is_loose) return l
        const oldUnit = l.billingUnit ?? l.product.base_unit
        const baseQty = toBaseUnit(l.qtyPcs, oldUnit, l.product.base_unit)
        const newDisplayQty = toDisplayUnit(baseQty, newUnit, l.product.base_unit)
        return { ...l, billingUnit: newUnit, qtyPcs: newDisplayQty }
      })
    )
  }

  // Update rate per piece (marks as edited if differs from master rate).
  const updateRate = (uid: string, rate: number) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid) return l
        const masterRate = l.product ? getSellingRatePerPiece(l.product) : 0
        return {
          ...l,
          rate: Math.max(0, rate),
          rateEdited: l.product != null && Math.abs(rate - masterRate) > 0.0001,
        }
      })
    )
  }

  // Reset rate to Product Master rate (1-click).
  const resetRate = (uid: string) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid || !l.product) return l
        return {
          ...l,
          rate: getSellingRatePerPiece(l.product),
          rateEdited: false,
        }
      })
    )
  }

  // Update GST percent per row.
  const updateGst = (uid: string, gst: number) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, gstPercent: gst } : l))
    )
  }

  // Update item name (editable inline).
  const updateItemName = (uid: string, name: string) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, itemName: name } : l))
    )
  }

  // Update HSN code (editable inline).
  const updateHsn = (uid: string, hsn: string) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, hsnCode: hsn } : l))
    )
  }

  const removeLine = (uid: string) => {
    setCart((prev) => prev.filter((l) => l.uid !== uid))
  }

  // ----------------------------------------------------------------------------
  // Custom / Unlisted item add
  // ----------------------------------------------------------------------------

  const addCustomItem = async () => {
    if (!customName.trim()) {
      toast({
        title: 'Item name required',
        description: 'Enter a name for the custom / unlisted item.',
        variant: 'destructive',
      })
      return
    }
    if (customQty <= 0) {
      toast({
        title: 'Quantity required',
        description: 'Enter a quantity greater than 0.',
        variant: 'destructive',
      })
      return
    }
    if (customRate <= 0) {
      toast({
        title: 'Selling rate required',
        description: 'Enter a selling rate greater than 0.',
        variant: 'destructive',
      })
      return
    }

    let productMasterId: number | null = null
    let productMaster: Product | null = null

    // Optionally save to Product Master first
    if (customSaveToMaster) {
      try {
        const sku = await ProductService.nextSku()
        const newId = await ProductService.create({
          sku,
          company_name: customCompany.trim() || 'Custom',
          name: customName.trim(),
          hsn_code: '',
          base_unit: 'Pcs',
          outer_unit: 'Pcs',
          conversion_factor: 1,
          is_loose: false,
          purchase_rate_per_outer_unit: 0,
          purchase_rate_per_piece: 0,
          selling_rate_per_piece: customRate,
          selling_rate_per_outer_unit: customRate,
          gst_percent: customGst,
          opening_stock_pcs: 0,
        })
        productMasterId = newId
        const newProd = await ProductService.get(newId)
        if (newProd) productMaster = newProd
        toast({
          title: 'Saved to Product Master',
          description: `${customName.trim()} added as ${sku}.`,
        })
      } catch (e) {
        toast({
          title: 'Product Master save failed',
          description: String(e),
          variant: 'destructive',
        })
      }
    }

    const newLine: CartLine = {
      uid: newUid(),
      product: productMaster,
      itemName: customName.trim(),
      customCompany: customCompany.trim() || undefined,
      peti: 0,
      chain: 0,
      loosePcs: customQty,
      qtyPcs: customQty,
      rate: customRate,
      rateEdited: false,
      gstPercent: customGst,
      hsnCode: '',
      purchaseRate: 0,
    }
    setCart((prev) => [...prev, newLine])
    // Reset custom form
    setCustomName('')
    setCustomCompany('')
    setCustomQty(1)
    setCustomRate(0)
    setCustomGst(0)
    setCustomSaveToMaster(false)
    setCustomFormOpen(false)
  }

  // ----------------------------------------------------------------------------
  // Reset form
  // ----------------------------------------------------------------------------
  const resetForm = async () => {
    setCart([])
    // Clear the original-qty map so a fresh bill doesn't carry over
    // edit-mode stock-cap corrections from the previous session.
    setOriginalItemQtys(new Map())
    setCustomerId('')
    setWalkInMode(false)
    setWalkInName('')
    setWalkInPhone('')
    setPaymentMode('Cash')
    setDate(todayISO())
    setApplyGst(true)
    setDiscountMode('₹')
    setDiscountValue(0)
    setAmountReceived(0)
    setAmountReceivedTouched(false)
    setLastSavedSale(null)
    setPrintOpen(false)
    if (!isEditMode) {
      const next = await SaleService.nextInvoiceNo(settings?.invoice_prefix || 'INV')
      setInvoiceNo(next)
    }
  }

  // ----------------------------------------------------------------------------
  // Save (create OR update) and print
  // ----------------------------------------------------------------------------
  // ---- In-flight double-submit lock ----
  // Synchronous useRef guard: a double-click on Save & Print, or a same-tick
  // double-fire (Enter-navigation onSubmit + window Ctrl+Enter listener both
  // firing on one keypress), returns immediately. React state (setSaving) is
  // async and cannot block the second call before the first re-render.
  // Released in `finally`.
  const savingLockRef = useRef(false)

  const saveAndPrint = async (opts?: { allowDuplicate?: boolean }) => {
    if (savingLockRef.current) return
    // Validate customer / walk-in
    let resolvedCustomerId: number | undefined
    let resolvedCustomerName: string
    if (walkInMode) {
      if (!walkInName.trim()) {
        toast({
          title: 'Party name required',
          description: 'Enter the walk-in / custom party name.',
          variant: 'destructive',
        })
        return
      }
      try {
        const walkIn = await CustomerService.findOrCreateWalkIn()
        resolvedCustomerId = walkIn.id
        resolvedCustomerName = walkInName.trim()
      } catch (e) {
        toast({
          title: 'Failed to resolve walk-in customer',
          description: String(e),
          variant: 'destructive',
        })
        return
      }
    } else {
      if (!customer) {
        toast({
          title: 'Customer required',
          description: 'Select a registered customer or toggle Walk-in / Custom Party.',
          variant: 'destructive',
        })
        return
      }
      resolvedCustomerId = customer.id
      resolvedCustomerName = customer.name
    }
    if (cart.length === 0) {
      toast({
        title: 'Empty cart',
        description: 'Add at least one product or custom item.',
        variant: 'destructive',
      })
      return
    }
    setSaving(true)
    savingLockRef.current = true
    try {
      const draft: SaleDraft = {
        invoice_no: invoiceNo,
        date,
        customer_id: resolvedCustomerId!,
        customer_name: resolvedCustomerName,
        payment_mode: paymentMode,
        subtotal: totals.subtotal,
        cgst: totals.cgst,
        sgst: totals.sgst,
        total_amount: totals.total,
        total_profit: totals.profit,
        total_margin_percent: totals.margin,
        discount_amount: totals.discountAmount,
        paid_amount: amountReceived,
        // Duplicate override — only set on the operator-confirmed retry.
        allowDuplicate: opts?.allowDuplicate === true,
        items: computedItems,
      }
      let savedSaleId: number
      if (isEditMode && editSaleId != null) {
        await SaleService.update(editSaleId, draft)
        savedSaleId = editSaleId
        toast({
          title: 'Bill updated',
          description: `${invoiceNo} · ${formatINR(totals.total)}`,
        })
      } else {
        savedSaleId = await SaleService.create(draft)
        toast({
          title: 'Bill saved & printed',
          description: `${invoiceNo} · ${formatINR(totals.total)}`,
        })
      }
      const saved = await SaleService.get(savedSaleId)
      if (saved) {
        setLastSavedSale({ sale: saved.sale, items: draft.items })
        setPrintOpen(true)
      }
      if (isEditMode) {
        // Edit mode — let the parent navigate back to the Sales Ledger
        onEditDone?.()
      } else {
        // Live POS mode — prep the next invoice
        await resetForm()
      }
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      if (msg.startsWith('DUPLICATE_SALE:') && opts?.allowDuplicate !== true) {
        // Warning confirmation — the service detected an exact repeat
        // (same customer + date + total + payment mode). Only save if the
        // operator explicitly confirms this is a genuine repeat sale.
        // Release the lock BEFORE the retry so the nested call isn't blocked
        // by its own guard (the outer `finally` re-clears harmlessly).
        savingLockRef.current = false
        const proceed = window.confirm(
          `${msg.replace('DUPLICATE_SALE:', '').trim()}\n\nSave this bill anyway?`
        )
        if (proceed) {
          await saveAndPrint({ allowDuplicate: true })
        }
      } else if (
        msg.startsWith('DUPLICATE_INVOICE:') ||
        msg.startsWith('DUPLICATE_SALE:')
      ) {
        // Hard block (duplicate invoice_no) or a declined duplicate — show a
        // clear destructive toast instead of silently failing.
        toast({ title: 'Duplicate bill blocked', description: msg, variant: 'destructive' })
      } else {
        toast({ title: 'Save failed', description: msg, variant: 'destructive' })
      }
    } finally {
      savingLockRef.current = false
      setSaving(false)
    }
  }

  // Keep the ref pointed at the LATEST render's saveAndPrint (stale-closure
  // fix for the window Ctrl+Enter listener + Enter-navigation onSubmit).
  useEffect(() => {
    saveAndPrintRef.current = saveAndPrint
  })

  // ----------------------------------------------------------------------------
  // Render
  // ----------------------------------------------------------------------------
  if (loadingEdit) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        <span className="ml-3">Loading invoice for edit...</span>
      </div>
    )
  }

  return (
    <div className="space-y-4" data-enter-scope onKeyDown={onEnterKeyDown}>
      <PageHeader
        title={isEditMode ? `Edit Invoice · ${invoiceNo}` : 'Sales Bill (POS / Billing)'}
        description={
          isEditMode
            ? 'Every field is editable. Saving reverses old stock and applies new stock atomically. Press Enter to move between fields, Ctrl+Enter to save.'
            : 'Add products or custom items, see live profit & GST, then save & print invoice. Press Enter to move between fields, Ctrl+Enter to save.'
        }
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-stretch">
        {/* Left: form + items */}
        <div className="flex flex-col gap-4 lg:col-span-2">
          <Card>
            <CardContent className="p-3.5 space-y-2.5">
              {/* Row 1: Invoice No / Date / Payment Mode / Discount */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Invoice No">
                  <Input
                    value={invoiceNo}
                    onChange={(e) => setInvoiceNo(e.target.value)}
                    className="font-mono text-xs"
                  />
                </Field>
                <Field label="Date">
                  <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </Field>
                <Field label="Payment Mode">
                  <Select
                    value={paymentMode}
                    onValueChange={(v: 'Cash' | 'Credit' | 'UPI') => {
                      setPaymentMode(v)
                      setAmountReceivedTouched(false)
                    }}
                  >
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Cash">Cash</SelectItem>
                      <SelectItem value="UPI">UPI</SelectItem>
                      <SelectItem value="Credit">Credit / Due</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={`Bill Discount (${discountMode})`}>
                  <div className="flex gap-1.5">
                    <Input
                      type="number"
                      min={0}
                      step="0.01"
                      value={discountValue}
                      onChange={(e) => setDiscountValue(Number(e.target.value))}
                      className="h-9 text-right text-xs"
                    />
                    <Select
                      value={discountMode}
                      onValueChange={(v: '₹' | '%') => setDiscountMode(v)}
                    >
                      <SelectTrigger className="h-9 w-[68px] text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="₹">₹ Flat</SelectItem>
                        <SelectItem value="%">% Percent</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </Field>
              </div>

              {/* Row 2: Customer (registered OR walk-in toggle) */}
              <Field label="Customer *" className="sm:col-span-2">
                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    {walkInMode ? (
                      <div className="grid grid-cols-2 gap-2">
                        <Input
                          placeholder="Walk-in / Custom Party Name"
                          value={walkInName}
                          onChange={(e) => setWalkInName(e.target.value)}
                          className="text-sm"
                        />
                        <Input
                          placeholder="Phone (optional)"
                          value={walkInPhone}
                          onChange={(e) => setWalkInPhone(e.target.value)}
                          className="text-sm"
                        />
                      </div>
                    ) : (
                      <Combobox<Customer>
                        items={customers ?? []}
                        value={customerId}
                        onValueChange={setCustomerId}
                        getItemValue={(c) => String(c.id)}
                        getItemLabel={(c) => `${c.customer_id} · ${c.name} (${c.route_area})`}
                        filterFn={(c, q) =>
                          c.name.toLowerCase().includes(q) ||
                          c.customer_id.toLowerCase().includes(q) ||
                          c.route_area.toLowerCase().includes(q) ||
                          (c.phone || '').toLowerCase().includes(q)
                        }
                        searchPlaceholder="Search customer..."
                        emptyText="No customer matches your search."
                        renderItem={(c) => (
                          <div className="flex flex-col leading-tight">
                            <span className="font-medium">{c.name}</span>
                            <span className="text-[11px] text-muted-foreground">
                              {c.customer_id} · {c.route_area}
                              {c.phone ? ` · ${c.phone}` : ''}
                            </span>
                          </div>
                        )}
                      />
                    )}
                  </div>
                  <Button
                    type="button"
                    variant={walkInMode ? 'default' : 'outline'}
                    size="sm"
                    className="h-9 shrink-0"
                    onClick={() => {
                      setWalkInMode((v) => !v)
                      setCustomerId('')
                      setWalkInName('')
                      setWalkInPhone('')
                    }}
                    title="Toggle Walk-in / Custom Party mode"
                  >
                    <User className="mr-1 h-3.5 w-3.5" />
                    {walkInMode ? 'Walk-in ON' : 'Walk-in'}
                  </Button>
                </div>
              </Field>

              {/* Row 3: Add Product + Custom item button */}
              <div className="flex items-end gap-2">
                <Field label="Add Product to Cart" className="flex-1">
                  <Combobox<Product>
                    items={products ?? []}
                    value=""
                    onValueChange={(v) => {
                      if (v) addProductToCart(v)
                    }}
                    getItemValue={(p) => String(p.id)}
                    getItemLabel={(p) =>
                      `${p.sku} · ${p.name} — Sell ${formatINR(getSellingRatePerPiece(p))}/Pcs · Margin ${formatINR(getProfitPerPiece(p))}/Pcs`
                    }
                    filterFn={(p, q) =>
                      p.name.toLowerCase().includes(q) ||
                      p.sku.toLowerCase().includes(q) ||
                      p.company_name.toLowerCase().includes(q) ||
                      p.hsn_code.toLowerCase().includes(q)
                    }
                    searchPlaceholder="Search by name / SKU / company / HSN..."
                    emptyText="No product matches. Use '+ Custom / Unlisted Item' or click 'Add as Custom Item'."
                    renderItem={(p) => (
                      <div className="flex w-full items-center justify-between gap-2 leading-tight">
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">{p.name}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {p.sku} · Stock {formatNumber(p.opening_stock_pcs, 0)} {p.base_unit}
                          </div>
                        </div>
                        <div className="shrink-0 text-right text-[11px]">
                          <div className="font-semibold text-emerald-700">
                            Sell {formatINR(getSellingRatePerPiece(p))}/{p.base_unit}
                          </div>
                          <div className="text-muted-foreground">
                            Margin {formatINR(getProfitPerPiece(p))}/{p.base_unit}
                          </div>
                        </div>
                      </div>
                    )}
                  />
                </Field>
                <Button
                  type="button"
                  variant={customFormOpen ? 'secondary' : 'outline'}
                  className="h-9 shrink-0"
                  onClick={() => setCustomFormOpen((v) => !v)}
                  title="Add an unlisted / custom item to the bill"
                >
                  <PackagePlus className="mr-1 h-4 w-4" /> Custom / Unlisted Item
                </Button>
              </div>

              {/* Custom item entry strip (collapsible) */}
              {customFormOpen && (
                <div className="rounded-md border border-dashed border-border bg-muted/30 p-3 space-y-2.5">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                    <Field label="Item Name *">
                      <Input
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                        placeholder="e.g. Notebook (200pg)"
                        className="text-sm"
                      />
                    </Field>
                    <Field label="Brand / Company">
                      <Input
                        value={customCompany}
                        onChange={(e) => setCustomCompany(e.target.value)}
                        placeholder="optional"
                        className="text-sm"
                      />
                    </Field>
                    <Field label="Qty (Pcs) *">
                      <Input
                        type="number"
                        min={0}
                        step="1"
                        value={customQty}
                        onChange={(e) => setCustomQty(Number(e.target.value))}
                        className="text-right text-sm"
                      />
                    </Field>
                    <Field label="Selling Rate / Pcs *">
                      <Input
                        type="number"
                        min={0}
                        step="0.01"
                        value={customRate}
                        onChange={(e) => setCustomRate(Number(e.target.value))}
                        className="text-right text-sm"
                      />
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="flex items-center gap-4">
                      <Field label="GST %">
                        <Select
                          value={String(customGst)}
                          onValueChange={(v) => setCustomGst(Number(v))}
                        >
                          <SelectTrigger className="h-9 w-[80px] text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {GST_OPTIONS.map((g) => (
                              <SelectItem key={g} value={String(g)}>
                                {g}%
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <label className="flex items-center gap-2 text-xs">
                        <Checkbox
                          checked={customSaveToMaster}
                          onCheckedChange={(v) => setCustomSaveToMaster(v === true)}
                        />
                        <span>Also save to Product Master</span>
                      </label>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setCustomFormOpen(false)}
                      >
                        <X className="mr-1 h-3.5 w-3.5" /> Cancel
                      </Button>
                      <Button size="sm" onClick={addCustomItem}>
                        <Plus className="mr-1 h-3.5 w-3.5" /> Add to Bill
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="flex-1 flex flex-col">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center justify-between">
                <span>Bill Items ({cart.length})</span>
                <span className="text-[11px] font-normal text-muted-foreground">
                  Every cell is editable — rate / qty / GST / name update totals live.
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex-1 p-0">
              {cart.length === 0 ? (
                <div className="p-4 text-center text-sm text-muted-foreground">
                  <Receipt className="mx-auto mb-1.5 h-7 w-7 opacity-40" />
                  Cart is empty. Add products above, or use{' '}
                  <span className="font-medium">+ Custom / Unlisted Item</span> for ad-hoc billing.
                </div>
              ) : (
                <div
                  className="scrollbar-thin overflow-auto"
                  style={{ maxHeight: 'calc(100vh - 280px)' }}
                >
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="min-w-[180px]">Item (editable)</TableHead>
                        <TableHead className="text-right">Peti · Chain · Loose</TableHead>
                        <TableHead className="text-right">Rate / Pcs</TableHead>
                        <TableHead className="text-right">GST%</TableHead>
                        <TableHead className="text-right">Taxable</TableHead>
                        <TableHead className="text-right">CGST</TableHead>
                        <TableHead className="text-right">SGST</TableHead>
                        <TableHead className="text-right">Total</TableHead>
                        <TableHead className="text-right">Profit</TableHead>
                        <TableHead></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {computedItems.map((item, idx) => {
                        const line = cart[idx]
                        const isLoose = line.product?.is_loose === true
                        const isCustom = line.product == null
                        const profitPerPcs = item.rate - item.purchase_rate
                        // ---- Effective available stock (edit-mode corrected) ----
                        // In edit mode, the original sale already deducted
                        // `originalItemQty` from the product's stock. So the
                        // effective available stock for THIS edit session is:
                        //   currentProductStock + originalItemQty
                        // This lets the user freely increase or decrease the
                        // qty without the input appearing "locked" at the
                        // original value. In Live POS mode (not editing),
                        // originalItemQty is 0 so this is just the current
                        // stock.
                        // Custom items (no product) have NO stock limit —
                        // any positive qty is allowed.
                        const originalItemQty = originalItemQtys.get(line.uid) ?? 0
                        const currentProductStock = line.product?.opening_stock_pcs ?? 0
                        const effectiveAvailableStock =
                          currentProductStock + originalItemQty
                        const effectiveQty = item.quantity_pcs
                        const willGoNegative =
                          !isCustom && effectiveQty > effectiveAvailableStock
                        return (
                          <TableRow key={line.uid}>
                            {/* Item Name (editable) + HSN (editable) */}
                            <TableCell>
                              <Input
                                value={line.itemName}
                                onChange={(e) => updateItemName(line.uid, e.target.value)}
                                className="h-8 w-full text-xs font-medium"
                              />
                              <div className="mt-1 flex items-center gap-1">
                                <span className="font-mono text-[10px] text-muted-foreground">HSN</span>
                                <Input
                                  value={line.hsnCode}
                                  onChange={(e) => updateHsn(line.uid, e.target.value)}
                                  className="h-6 w-20 text-[10px] font-mono"
                                />
                                {isCustom && (
                                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-700">
                                    Custom
                                  </span>
                                )}
                                {line.product && (
                                  <span className="font-mono text-[10px] text-muted-foreground">
                                    {line.product.sku}
                                  </span>
                                )}
                              </div>
                              {willGoNegative && (
                                <div className="mt-0.5 flex items-center gap-1 text-[10px] text-amber-600">
                                  <AlertTriangle className="h-3 w-3" />
                                  Low stock: {formatNumber(effectiveQty, 0)} vs {formatNumber(effectiveAvailableStock, 0)} avail
                                  {isEditMode && originalItemQty > 0 && (
                                    <span className="text-[9px] text-muted-foreground">
                                      (incl. {formatNumber(originalItemQty, 0)} from this bill)
                                    </span>
                                  )}
                                </div>
                              )}
                            </TableCell>

                            {/* Qty: Peti / Chain / Loose for packaged; single + unit for loose; single for custom */}
                            {/* All qty inputs use `value={n || ''}` so 0 shows as an
                                empty input — this lets the user clear the field and
                                type a new value without fighting a "0" that won't
                                go away. onBlur normalizes empty/NaN back to 0. */}
                            <TableCell className="text-right">
                              {isLoose ? (
                                <div className="flex items-center justify-end gap-1">
                                  <Input
                                    type="number"
                                    min={0}
                                    step="0.001"
                                    value={line.qtyPcs || ''}
                                    onChange={(e) =>
                                      updateLooseQty(
                                        line.uid,
                                        e.target.value === '' ? NaN : Number(e.target.value)
                                      )
                                    }
                                    onBlur={() => normalizeLooseQtyOnBlur(line.uid)}
                                    className="h-8 w-20 text-right text-xs"
                                  />
                                  <Select
                                    value={line.billingUnit ?? line.product!.base_unit}
                                    onValueChange={(v) => updateBillingUnit(line.uid, v)}
                                  >
                                    <SelectTrigger className="h-8 w-16 text-xs">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {LOOSE_BILLING_UNITS.map((u) => (
                                        <SelectItem key={u} value={u}>
                                          {u}
                                        </SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                </div>
                              ) : isCustom ? (
                                <div className="flex items-center justify-end">
                                  <Input
                                    type="number"
                                    min={0}
                                    step="1"
                                    value={line.loosePcs || ''}
                                    onChange={(e) =>
                                      updatePackagedQty(
                                        line.uid,
                                        'loosePcs',
                                        e.target.value === '' ? NaN : Number(e.target.value)
                                      )
                                    }
                                    onBlur={() => normalizeQtyOnBlur(line.uid)}
                                    className="h-8 w-20 text-right text-xs"
                                  />
                                  <span className="ml-1 text-xs text-muted-foreground">Pcs</span>
                                </div>
                              ) : (
                                <div className="flex items-center justify-end gap-1">
                                  <div className="flex flex-col items-end">
                                    <Input
                                      type="number"
                                      min={0}
                                      step="1"
                                      value={line.peti || ''}
                                      onChange={(e) =>
                                        updatePackagedQty(
                                          line.uid,
                                          'peti',
                                          e.target.value === '' ? NaN : Number(e.target.value)
                                        )
                                      }
                                      onBlur={() => normalizeQtyOnBlur(line.uid)}
                                      className="h-7 w-14 text-right text-[11px]"
                                      title={`Peti / Carton (× ${line.product!.conversion_factor || 1})`}
                                    />
                                    <span className="text-[9px] text-muted-foreground">
                                      {line.product!.outer_unit} × {line.product!.conversion_factor || 1}
                                    </span>
                                  </div>
                                  <div className="flex flex-col items-end">
                                    <Input
                                      type="number"
                                      min={0}
                                      step="1"
                                      value={line.chain || ''}
                                      onChange={(e) =>
                                        updatePackagedQty(
                                          line.uid,
                                          'chain',
                                          e.target.value === '' ? NaN : Number(e.target.value)
                                        )
                                      }
                                      onBlur={() => normalizeQtyOnBlur(line.uid)}
                                      className="h-7 w-12 text-right text-[11px]"
                                      title={`Chain (× ${CHAIN_CONVERSION})`}
                                    />
                                    <span className="text-[9px] text-muted-foreground">×{CHAIN_CONVERSION}</span>
                                  </div>
                                  <div className="flex flex-col items-end">
                                    <Input
                                      type="number"
                                      min={0}
                                      step="1"
                                      value={line.loosePcs || ''}
                                      onChange={(e) =>
                                        updatePackagedQty(
                                          line.uid,
                                          'loosePcs',
                                          e.target.value === '' ? NaN : Number(e.target.value)
                                        )
                                      }
                                      onBlur={() => normalizeQtyOnBlur(line.uid)}
                                      className="h-7 w-12 text-right text-[11px]"
                                      title="Loose Pcs"
                                    />
                                    <span className="text-[9px] text-muted-foreground">Pcs</span>
                                  </div>
                                </div>
                              )}
                              <div className="mt-0.5 text-right text-[10px] text-muted-foreground">
                                = {formatNumber(effectiveQty, isLoose ? 3 : 0)}{' '}
                                {line.product?.base_unit ?? 'Pcs'}
                              </div>
                            </TableCell>

                            {/* Selling Rate / Pcs (editable + Edited badge + reset) */}
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-1">
                                <Input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  value={line.rate}
                                  onChange={(e) => updateRate(line.uid, Number(e.target.value))}
                                  className={`h-8 w-24 text-right text-xs font-medium ${
                                    profitPerPcs < 0 ? 'border-red-400 text-red-700' : ''
                                  }`}
                                />
                                {line.rateEdited && (
                                  <button
                                    type="button"
                                    onClick={() => resetRate(line.uid)}
                                    className="flex items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[9px] font-semibold text-amber-700 hover:bg-amber-200"
                                    title="Edited from Product Master rate — click to reset"
                                  >
                                    Edited
                                    <ResetIcon className="h-2.5 w-2.5" />
                                  </button>
                                )}
                              </div>
                              <div className="mt-0.5 text-[10px] text-muted-foreground">
                                Buy ₹{formatNumber(item.purchase_rate, 2)}
                              </div>
                              {profitPerPcs < 0 && (
                                <div className="text-[10px] font-semibold text-red-600">
                                  ⚠ ₹{formatNumber(profitPerPcs, 2)}/Pcs loss
                                </div>
                              )}
                            </TableCell>

                            {/* GST % (per-row dropdown) */}
                            <TableCell className="text-right">
                              <Select
                                value={String(line.gstPercent)}
                                onValueChange={(v) => updateGst(line.uid, Number(v))}
                              >
                                <SelectTrigger className="h-8 w-[68px] text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {GST_OPTIONS.map((g) => (
                                    <SelectItem key={g} value={String(g)}>
                                      {g}%
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              {!applyGst && (
                                <div className="mt-0.5 text-[9px] text-amber-600">GST off globally</div>
                              )}
                            </TableCell>

                            {/* Taxable, CGST, SGST, Total, Profit */}
                            <TableCell className="text-right text-xs">{formatINR(item.taxable_amount)}</TableCell>
                            <TableCell className="text-right text-xs">{item.cgst > 0 ? formatINR(item.cgst) : '—'}</TableCell>
                            <TableCell className="text-right text-xs">{item.sgst > 0 ? formatINR(item.sgst) : '—'}</TableCell>
                            <TableCell className="text-right text-xs font-semibold">{formatINR(item.total)}</TableCell>
                            <TableCell className="text-right text-xs">
                              <span className={item.item_profit >= 0 ? 'text-emerald-600' : 'text-red-600'}>
                                {formatINR(item.item_profit)}
                              </span>
                              <div className="text-[10px] text-muted-foreground">
                                {formatNumber(item.item_margin_percent, 1)}%
                              </div>
                            </TableCell>
                            <TableCell>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-destructive"
                                onClick={() => removeLine(line.uid)}
                              >
                                <X className="h-3.5 w-3.5" />
                              </Button>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Right: compact billing controls + summary + actions */}
        <div className="space-y-3">
          {/* ---- Billing Controls card (Apply GST + Amount Received) ---- */}
          <Card>
            <CardContent className="p-3 space-y-2.5">
              <div className="grid grid-cols-2 gap-2.5 items-center">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-muted-foreground">Apply GST</div>
                    <div className="text-[10px] text-muted-foreground">
                      {applyGst ? 'Per-row GST %' : 'GST off globally'}
                    </div>
                  </div>
                  <Switch checked={applyGst} onCheckedChange={setApplyGst} />
                </div>
                <Field label="Amount Received / Paid">
                  <Input
                    type="number"
                    min={0}
                    step="0.01"
                    value={amountReceived}
                    onChange={(e) => {
                      setAmountReceived(Number(e.target.value))
                      setAmountReceivedTouched(true)
                    }}
                    className="h-8 text-right text-xs"
                  />
                </Field>
              </div>
              {/* Balance due / change display */}
              {totals.total > 0 && (
                <div className="rounded-md bg-muted/40 px-2 py-1 text-[11px]">
                  {amountReceived >= totals.total ? (
                    <span className="text-emerald-700">
                      Change: <span className="font-semibold">{formatINR(amountReceived - totals.total)}</span>
                    </span>
                  ) : (
                    <span className="text-amber-700">
                      Balance Due: <span className="font-semibold">{formatINR(totals.total - amountReceived)}</span>
                    </span>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* ---- Bill Summary (compact) ---- */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Bill Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5 p-3.5 text-xs">
              <Row label="Subtotal (Taxable)" value={formatINR(totals.subtotal)} />
              <Row label="CGST" value={applyGst ? formatINR(totals.cgst) : '₹0.00 (off)'} />
              <Row label="SGST" value={applyGst ? formatINR(totals.sgst) : '₹0.00 (off)'} />
              <Row label="Pre-Discount Total" value={formatINR(totals.preDiscountTotal)} />
              {totals.discountAmount > 0 && (
                <Row
                  label={`Discount (${discountMode})`}
                  value={`− ${formatINR(totals.discountAmount)}`}
                  highlight
                />
              )}
              <div className="border-t border-border pt-1.5" />
              <Row label="Grand Total" value={formatINR(totals.total)} bold />
              <div className="truncate rounded bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
                <span className="font-semibold text-foreground">In Words:</span>{' '}
                {amountToWords(totals.total)}
              </div>

              {/* 2×2 compact stat grid */}
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-md bg-muted/40 p-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total Profit</span>
                  <span className={totals.profit >= 0 ? 'font-semibold text-emerald-600' : 'font-semibold text-red-600'}>
                    {formatINR(totals.profit)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Margin</span>
                  <span className="font-medium">{formatNumber(totals.margin, 1)}%</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Avg Profit/Pc</span>
                  <span className={totals.qty > 0 ? 'text-emerald-700' : 'text-muted-foreground'}>
                    {formatINR(totals.qty > 0 ? totals.profit / totals.qty : 0)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Items / Pcs</span>
                  <span className="font-medium">{cart.length} / {formatNumber(totals.qty, 0)}</span>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* ---- Horizontal action row: Save & Print + Reset ---- */}
          <div className="flex gap-2">
            <Button onClick={() => void saveAndPrint()} disabled={saving} className="flex-1 h-9">
              {saving ? (
                <>
                  <div className="mr-1.5 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
                  Saving...
                </>
              ) : (
                <>
                  {isEditMode ? <Pencil className="mr-1.5 h-4 w-4" /> : <Save className="mr-1.5 h-4 w-4" />}
                  {isEditMode ? 'Update Bill' : 'Save & Print'}
                </>
              )}
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                if (isEditMode) {
                  onEditDone?.()
                } else {
                  resetForm()
                }
              }}
              className="h-9 px-3"
            >
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> {isEditMode ? 'Cancel' : 'Reset'}
            </Button>
          </div>

          {lastSavedSale && (
            <Button
              variant="secondary"
              className="h-8 w-full text-xs"
              onClick={() => setPrintOpen(true)}
            >
              <Printer className="mr-1 h-3.5 w-3.5" /> Reprint {lastSavedSale.sale.invoice_no}
            </Button>
          )}
        </div>
      </div>

      {printOpen && lastSavedSale && (
        <PrintableInvoice
          sale={lastSavedSale.sale}
          items={lastSavedSale.items}
          store={settings}
          customer={
            walkInMode
              ? ({
                  id: lastSavedSale.sale.customer_id,
                  customer_id: 'WALK-IN',
                  name: lastSavedSale.sale.customer_name,
                  route_area: 'Walk-in',
                  phone: walkInPhone,
                  opening_balance: 0,
                  created_at: '',
                } as Customer)
              : customer
          }
          onClose={() => setPrintOpen(false)}
        />
      )}
    </div>
  )
}

// ----------------------------------------------------------------------------
// Printable Invoice — Compact A5 Memo / Tax Invoice Slip
// ----------------------------------------------------------------------------
// (Preserved verbatim from the previous version — handles half-a4 / a4 /
// thermal-80mm print formats via isolated iframe printing.)
// ----------------------------------------------------------------------------

interface PrintableProps {
  sale: Sale
  items: SaleDraftItem[]
  store: ReturnType<typeof useSettings>
  customer: Customer | undefined
  onClose: () => void
}

const PAPER_PREVIEW_WIDTH: Record<PrintFormat, string> = {
  'half-a4': '200mm',
  'a4': '190mm',
  'thermal-80mm': '80mm',
}

const STORE_NAME = 'MATRI ENTERPRISE'
const STORE_SUBTITLE = 'Distributor Of : Too Yumn / Trsna Water / Manpasand'
const STORE_ADDRESS = '51, ELACHI CHAKRABORTYPARA ROAD, KOLKATA-700 151'
const STORE_GSTIN = '19DSFPM8845F1Z8'
const STORE_MOBILE = '8777746395 / 9874532121'
const BANK_NAME = 'Bandhan Bank, Rajpur Branch'
const BANK_AC_NAME = 'MATRI ENTERPRISE'
const BANK_AC_NO = '20100077079708'
const BANK_IFSC = 'BDBL0001028'

export function PrintableInvoice({ sale, items, store, customer, onClose }: PrintableProps) {
  const getFormat = (): PrintFormat => {
    const f = store?.print_format
    if (f === 'half-a4' || f === 'a4' || f === 'thermal-80mm') return f
    try {
      const saved = localStorage.getItem('matri.invoice.paperSize')
      if (saved === 'half-a4' || saved === 'a4' || saved === 'thermal-80mm') return saved
    } catch { /* ignore */ }
    return 'half-a4'
  }
  const [paperSize, setPaperSize] = useState<PrintFormat>(getFormat)

  useEffect(() => {
    try { localStorage.setItem('matri.invoice.paperSize', paperSize) } catch { /* ignore */ }
  }, [paperSize])

  const partyName = customer?.name ?? sale.customer_name
  const partyAddress = customer?.route_area || ''
  const partyGstin = customer?.gstin || ''

  const anyGstApplied = items.some((it) => it.gst_percent > 0)
  const gstPercentForDisplay = items[0]?.gst_percent ?? 0
  const gstHalfPct = gstPercentForDisplay / 2
  // Discount line shown in the bottom calc block when present.
  const discountAmount = (sale as any).discount_amount || 0

  const handlePrint = () => {
    const html = buildInvoiceHtml(sale, items as any, customer, paperSize)
    const css = buildPrintCss(paperSize)
    printInvoiceInIframe(html, css)
  }

  const handleDownloadPdf = () => {
    const html = buildInvoiceHtml(sale, items as any, customer, paperSize)
    const css = buildPrintCss(paperSize)
    const filename = `${sale.invoice_no}_${partyName}`
    downloadInvoicePdf(html, css, filename)
  }

  return (
    <div className="print-modal-root no-print-bg fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/50 p-4">
      <div className="my-4 w-full max-w-3xl">
        <div className="no-print mb-2 flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-muted-foreground">Paper:</span>
          <Select value={paperSize} onValueChange={(v) => setPaperSize(v as PrintFormat)}>
            <SelectTrigger className="h-8 w-[210px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="half-a4">Half-A4 Landscape (210×148mm)</SelectItem>
              <SelectItem value="a4">Full A4 (210×297mm)</SelectItem>
              <SelectItem value="thermal-80mm">Thermal Roll 80mm</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={handlePrint}>
            <Printer className="mr-1 h-4 w-4" /> Print
          </Button>
          <Button variant="outline" onClick={handleDownloadPdf}>
            <FileDown className="mr-1 h-4 w-4" /> Download PDF
          </Button>
          <Button variant="ghost" onClick={onClose}>
            <X className="mr-1 h-4 w-4" /> Close
          </Button>
        </div>

        <div
          id="printable-invoice"
          className="print-area memo-slip rounded-lg bg-white text-black"
          data-paper-size={paperSize}
          style={{ maxWidth: PAPER_PREVIEW_WIDTH[paperSize], padding: '3mm 5mm' }}
        >
          <div className="text-center leading-tight">
            <div className="memo-row flex items-start justify-between text-[10px] font-bold uppercase">
              <span>TAX INVOICE</span>
              <span>Date : {formatDate(sale.date)}</span>
            </div>
            <div className="mt-0.5 text-xl font-extrabold uppercase tracking-wide leading-none">
              {STORE_NAME}
            </div>
            <div className="mt-1">
              <span className="border-2 border-black px-3 py-0.5 text-[9px] font-bold">
                {STORE_SUBTITLE}
              </span>
            </div>
            <div className="mt-1 text-[9px] font-medium leading-tight">
              {STORE_ADDRESS}
            </div>
            <div className="memo-row mt-0.5 flex items-center justify-center text-[9px] leading-tight">
              <span><span className="font-bold">GSTIN:</span>{' '}
                <span className="font-mono">{STORE_GSTIN}</span>
              </span>
              <span className="mx-2">·</span>
              <span><span className="font-bold">Mobile:</span> {STORE_MOBILE}</span>
            </div>
          </div>

          <div className="memo-grid-2 mt-1.5 grid grid-cols-2 text-[10px] border-2 border-black">
            <div className="border-r-2 border-black p-1 leading-tight">
              <div><span className="font-bold">Party Name :</span> {partyName}</div>
              <div><span className="font-bold">Address :</span> {partyAddress || '—'}</div>
              <div><span className="font-bold">Party GST No. :</span> <span className="font-mono">{partyGstin || '—'}</span></div>
            </div>
            <div className="p-1 text-right leading-tight">
              <div><span className="font-bold">Invoice No. :</span> <span className="font-mono font-bold">{sale.invoice_no}</span></div>
              <div><span className="font-bold">Invoice Date :</span> {formatDate(sale.date)}</div>
              <div><span className="font-bold">Payment :</span> {sale.payment_mode}</div>
            </div>
          </div>

          <table className="memo-table mt-1.5 w-full border-collapse text-[9.5px]">
            <thead>
              <tr className="border-2 border-black bg-gray-100 font-bold uppercase">
                <th className="border border-black px-1 py-0.5 text-left" style={{ width: '40%' }}>
                  DESCRIPTION OF GOODS
                </th>
                <th className="border border-black px-1 py-0.5 text-center" style={{ width: '12%' }}>HSN Code</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '12%' }}>Qnty.</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '15%' }}>Rate</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '21%' }}>AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it, i) => (
                <tr key={i} className="border border-black">
                  <td className="border border-black px-1 py-0.5 leading-tight">
                    <div className="font-medium">{it.product_name}</div>
                  </td>
                  <td className="border border-black px-1 py-0.5 text-center font-mono leading-tight">
                    {it.hsn_code || '—'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right leading-tight">
                    {formatNumber(it.quantity_pcs, 0)}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right leading-tight">
                    {formatINR(it.rate)}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right font-medium leading-tight">
                    {formatINR(it.taxable_amount)}
                  </td>
                </tr>
              ))}
              {items.length < 5 &&
                Array.from({ length: 5 - items.length }).map((_, i) => (
                  <tr key={`empty-${i}`} className="border border-black">
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                  </tr>
                ))}
            </tbody>
          </table>

          <div className="memo-row mt-1 flex items-end justify-between text-[10px]">
            <div className="flex-1 pr-2 leading-tight">
              <span className="font-bold">Rupees in words:</span>{' '}
              <span className="italic">{amountToWords(sale.total_amount)}</span>
            </div>
            <table className="memo-table w-2/5 border-collapse text-[10px]">
              <tbody>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">Total Amount</td>
                  <td className="border border-black px-1 py-0.5 text-right font-medium">
                    {formatINR(sale.subtotal)}
                  </td>
                </tr>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">
                    {anyGstApplied ? `Add : CGST    ${formatNumber(gstHalfPct, 2)}%` : 'Add : CGST    0%'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right">
                    {anyGstApplied ? formatINR(sale.cgst) : '—'}
                  </td>
                </tr>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">
                    {anyGstApplied ? `Add : SGST    ${formatNumber(gstHalfPct, 2)}%` : 'Add : SGST    0%'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right">
                    {anyGstApplied ? formatINR(sale.sgst) : '—'}
                  </td>
                </tr>
                {discountAmount > 0 && (
                  <tr className="border border-black">
                    <td className="border border-black px-1 py-0.5 font-bold">Less : Discount</td>
                    <td className="border border-black px-1 py-0.5 text-right text-red-700">
                      − {formatINR(discountAmount)}
                    </td>
                  </tr>
                )}
                <tr className="border-2 border-black bg-gray-100">
                  <td className="border border-black px-1 py-1 text-[11px] font-extrabold">
                    Grand Total
                  </td>
                  <td className="border border-black px-1 py-1 text-right text-[11px] font-extrabold">
                    {formatINR(sale.total_amount)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="memo-grid-2 mt-1 grid grid-cols-2 gap-2 border-t-2 border-black pt-1 text-[8px] leading-tight">
            <div>
              <div className="font-bold uppercase">Bank Details:</div>
              <div>Bank Name &amp; Branch : {BANK_NAME}</div>
              <div>A/c Name : {BANK_AC_NAME}, A/c No. : {BANK_AC_NO}</div>
              <div>IFSC Code : {BANK_IFSC}</div>
            </div>
            <div className="text-right">
              <div className="font-bold">For, {STORE_NAME}</div>
              <div className="mt-3 text-[8px] text-gray-700">
                Authorised Signatory
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function Field({
  label,
  children,
  className,
}: {
  label: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={className}>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}

function Row({
  label,
  value,
  bold,
  highlight,
}: {
  label: string
  value: React.ReactNode
  bold?: boolean
  highlight?: boolean
}) {
  return (
    <div className={`flex items-center justify-between ${highlight ? 'text-amber-700' : ''}`}>
      <span className="text-muted-foreground">{label}</span>
      <span className={bold ? 'text-lg font-bold text-foreground' : 'font-medium text-foreground'}>
        {value}
      </span>
    </div>
  )
}
