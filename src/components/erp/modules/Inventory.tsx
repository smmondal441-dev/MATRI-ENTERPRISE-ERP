'use client'

import { useState, useMemo, useEffect } from 'react'
import {
  useInventory,
  usePurchases,
  useSales,
  useAllSaleItems,
  useDamages,
  usePurchaseReturns,
  useSalesReturns,
  useSettings,
} from '@/lib/hooks/use-erp'
import {
  ProductService,
  getPurchaseRatePerPiece,
  getPurchaseRatePerOuterUnit,
  getSellingRatePerOuterUnit,
  type InventoryRow,
} from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  downloadCSV,
  todayISO,
  formatDate,
  formatGramsToKgGm,
  toBaseGrams,
} from '@/lib/utils/format'
import { printInvoiceInIframe } from '@/lib/print/printUtils'
import Decimal from 'decimal.js'
import { PageHeader, EmptyState, TableSkeleton, SmartEmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import {
  Warehouse,
  Search,
  Download,
  AlertTriangle,
  Clock,
  Skull,
  Pencil,
  X,
  RefreshCw,
  Printer,
  CalendarDays,
} from 'lucide-react'
import type { Product } from '@/lib/db/dexie'
import { useConfirm } from '@/components/erp/ConfirmDialog'

// ----------------------------------------------------------------------------
// Inventory · Real-time Stock Ledger with Day-Wise Movement & PDF Reports
// ----------------------------------------------------------------------------
// Upgrades in this revision:
//   - Day-Wise / Date-Range Stock Movement: Date Filter Bar with quick presets
//     (Today / Yesterday / This Month / All Time) + custom From/To date inputs.
//     Backward-reconciled math computes each product's opening stock at
//     fromDate and closing stock at toDate by reversing all post-period and
//     in-period movements from the live closing balance.
//   - New table columns: SKU | Product | Pack Size | Conv | Opening (Pcs) |
//     Purchased (+) | Sold (-) | Dmg/Ret | Closing (Pcs) | Closing (Outer) |
//     Stock Value (₹). Sticky header. Color-coded rows (red for negative
//     closing, amber for zero closing).
//   - 1-Click Print / Save PDF: A4 Landscape, company-grouped with subtotals,
//     KPI summary strip, color-coded rows, footer with timestamp + signatory.
//   - CSV export includes the day-wise columns.
// ----------------------------------------------------------------------------

type InvTab = 'all' | 'near-expiry' | 'expired' | 'damaged-stock'
type StockStatusFilter = 'all' | 'in' | 'low' | 'out' | 'negative'
type TypeFilter = 'all' | 'packaged' | 'loose'
type DatePreset = 'today' | 'yesterday' | 'this-month' | 'all-time' | 'custom'

const LOW_STOCK_THRESHOLD = 10

// ----------------------------------------------------------------------------
// Day-wise movement row — extends InventoryRow with period + opening/closing
// at the selected date range.
// ----------------------------------------------------------------------------

interface DayWiseRow extends InventoryRow {
  // Movements strictly AFTER toDate (reversed from live to get closing@toDate)
  post_purchased_pcs: number
  post_sold_pcs: number
  post_damaged_pcs: number // godown + store
  post_purchase_returned_pcs: number
  post_sales_returned_pcs: number // restock=true only
  // Movements WITHIN [fromDate, toDate]
  period_purchased_pcs: number
  period_sold_pcs: number
  period_damaged_pcs: number // godown + store
  period_purchase_returned_pcs: number
  period_sales_returned_pcs: number // restock=true only
  // Computed backward-reconciled values
  closing_at_to_date: number // = liveStockPcs - postPurchased + postSold + postDamaged + postPurRet - postSalesRet
  opening_at_from_date: number // = closing_at_to_date - periodPurchased + periodSold + periodDamaged + periodPurRet - periodSalesRet
  period_dmg_ret_pcs: number // = period_damaged_pcs + period_purchase_returned_pcs (display convenience)
  stock_value: number // = closing_at_to_date * purchaseRatePerPiece
  closing_outer: number // = pcsPerPeti > 1 ? Math.trunc(closing_at_to_date / pcsPerPeti) : 0
  closing_loose_pcs: number // remainder after outer conversion
}

export function Inventory() {
  const inventory = useInventory()
  const purchases = usePurchases()
  const sales = useSales()
  const allSaleItems = useAllSaleItems()
  const damages = useDamages()
  const purchaseReturns = usePurchaseReturns()
  const salesReturns = useSalesReturns()
  const settings = useSettings()
  const { toast } = useToast()
  const confirm = useConfirm()

  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<InvTab>('all')
  const [companyFilter, setCompanyFilter] = useState<string>('all')
  const [categoryFilter, setCategoryFilter] = useState<string>('all')
  const [stockStatusFilter, setStockStatusFilter] =
    useState<StockStatusFilter>('all')
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [editRow, setEditRow] = useState<InventoryRow | null>(null)

  // ---- Date filter state ----
  const [datePreset, setDatePreset] = useState<DatePreset>('all-time')
  const [fromDate, setFromDate] = useState<string>('')
  const [toDate, setToDate] = useState<string>('')

  // ---- Apply date preset → fromDate / toDate ----
  useEffect(() => {
    const today = todayISO()
    const now = new Date()
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    switch (datePreset) {
      case 'today':
        setFromDate(today)
        setToDate(today)
        break
      case 'yesterday': {
        const y = new Date(now)
        y.setDate(y.getDate() - 1)
        const yStr = y.toISOString().slice(0, 10)
        setFromDate(yStr)
        setToDate(yStr)
        break
      }
      case 'this-month':
        setFromDate(`${ym}-01`)
        setToDate(today)
        break
      case 'all-time':
        setFromDate('')
        setToDate('')
        break
      case 'custom':
        // Don't override — user is typing custom dates
        break
    }
  }, [datePreset])

  const isAllTime = !fromDate && !toDate

  // ---- Build lookup maps for fast date-range filtering ----
  // Each map is keyed by productId (string) for O(1) lookup during the
  // per-product movement calculation.
  const purchasesByProduct = useMemo(() => {
    const m = new Map<string, typeof purchases>()
    if (!purchases) return m
    for (const p of purchases) {
      if (p.is_deleted) continue
      const pid = String(p.product_id)
      let arr = m.get(pid)
      if (!arr) {
        arr = []
        m.set(pid, arr)
      }
      arr.push(p)
    }
    return m
  }, [purchases])

  const saleItemsByProduct = useMemo(() => {
    const m = new Map<string, typeof allSaleItems>()
    if (!allSaleItems) return m
    for (const si of allSaleItems) {
      if (si.product_id == null) continue
      const pid = String(si.product_id)
      let arr = m.get(pid)
      if (!arr) {
        arr = []
        m.set(pid, arr)
      }
      arr.push(si)
    }
    return m
  }, [allSaleItems])

  const damagesByProduct = useMemo(() => {
    const m = new Map<string, typeof damages>()
    if (!damages) return m
    for (const d of damages) {
      const pid = String(d.product_id)
      let arr = m.get(pid)
      if (!arr) {
        arr = []
        m.set(pid, arr)
      }
      arr.push(d)
    }
    return m
  }, [damages])

  const purchaseReturnsByProduct = useMemo(() => {
    const m = new Map<string, typeof purchaseReturns>()
    if (!purchaseReturns) return m
    for (const pr of purchaseReturns) {
      const pid = String(pr.product_id)
      let arr = m.get(pid)
      if (!arr) {
        arr = []
        m.set(pid, arr)
      }
      arr.push(pr)
    }
    return m
  }, [purchaseReturns])

  const salesReturnsByProduct = useMemo(() => {
    const m = new Map<string, typeof salesReturns>()
    if (!salesReturns) return m
    for (const sr of salesReturns) {
      const pid = String(sr.product_id)
      let arr = m.get(pid)
      if (!arr) {
        arr = []
        m.set(pid, arr)
      }
      arr.push(sr)
    }
    return m
  }, [salesReturns])

  // ---- Sales date lookup: sale_id → sale.date ----
  // sale_items don't carry their own date; we need the parent sale's date to
  // bucket sold quantities by day for the day-wise movement analysis.
  const salesDateMap = useMemo(() => {
    const m = new Map<string, string>()
    if (!sales) return m
    for (const s of sales) {
      if (s.id == null) continue
      m.set(String(s.id), (s.date || '').slice(0, 10))
    }
    return m
  }, [sales])

  // ---- Compute day-wise rows with backward-reconciled math ----
  // For each product:
  //   liveStockPcs = product.opening_stock_pcs (the live running balance)
  //
  // When a date range [fromDate, toDate] is active (not All Time):
  //   postPurchased   = sum(purchases where date > toDate)
  //   postSold        = sum(sale_items where sale.date > toDate)
  //   postDamaged     = sum(damages where date > toDate)  [godown + store]
  //   postPurRet      = sum(purchase_returns where date > toDate)
  //   postSalesRet    = sum(sales_returns where date > toDate AND restock=true)
  //   closingAtToDate = liveStockPcs - postPurchased + postSold + postDamaged
  //                              + postPurRet - postSalesRet
  //
  //   periodPurchased  = sum(purchases where fromDate <= date <= toDate)
  //   periodSold       = sum(sale_items where fromDate <= sale.date <= toDate)
  //   periodDamaged    = sum(damages where fromDate <= date <= toDate)
  //   periodPurRet     = sum(purchase_returns where fromDate <= date <= toDate)
  //   periodSalesRet   = sum(sales_returns where fromDate <= date <= toDate AND restock=true)
  //   openingAtFromDate = closingAtToDate - periodPurchased + periodSold
  //                              + periodDamaged + periodPurRet - periodSalesRet
  //
  // When All Time is selected, opening = 0 (or the product's seed), and
  // closing = liveStockPcs. Period movements = the full cumulative totals
  // (matching the existing InventoryRow fields).
  const dayWiseRows: DayWiseRow[] = useMemo(() => {
    if (!inventory) return []
    return inventory.map((row) => {
      const pid = String(row.product.id)
      const cf = Number(row.product.conversion_factor) || 1
      const liveStockPcs = row.product.opening_stock_pcs

      // ---- Helper: in-range predicate ----
      // dateStr is YYYY-MM-DD. Empty fromDate means "beginning of time";
      // empty toDate means "end of time".
      const inRange = (dateStr: string | undefined | null): boolean => {
        if (!dateStr) return false
        const d = dateStr.slice(0, 10)
        if (fromDate && d < fromDate) return false
        if (toDate && d > toDate) return false
        return true
      }
      const afterRange = (dateStr: string | undefined | null): boolean => {
        if (!dateStr || !toDate) return false
        return dateStr.slice(0, 10) > toDate
      }

      // ---- Post-period movements (strictly after toDate) ----
      let postPurchased = 0
      let postSold = 0
      let postDamaged = 0
      let postPurRet = 0
      let postSalesRet = 0
      for (const p of purchasesByProduct.get(pid) ?? []) {
        if (afterRange(p.date)) postPurchased += p.total_pcs
      }
      // sale_items don't carry their own date — join via sale_id to the
      // parent sale's date using the salesDateMap built from useSales().
      for (const si of saleItemsByProduct.get(pid) ?? []) {
        const saleDate = salesDateMap.get(String(si.sale_id))
        if (saleDate && afterRange(saleDate)) postSold += si.quantity_pcs
      }
      for (const d of damagesByProduct.get(pid) ?? []) {
        if (afterRange(d.date)) postDamaged += d.total_pcs
      }
      for (const pr of purchaseReturnsByProduct.get(pid) ?? []) {
        if (afterRange(pr.date)) postPurRet += pr.total_pcs
      }
      for (const sr of salesReturnsByProduct.get(pid) ?? []) {
        if (sr.restock && afterRange(sr.date)) postSalesRet += sr.total_pcs
      }

      // ---- Period movements (within [fromDate, toDate]) ----
      let periodPurchased = 0
      let periodSold = 0
      let periodDamaged = 0
      let periodPurRet = 0
      let periodSalesRet = 0
      for (const p of purchasesByProduct.get(pid) ?? []) {
        if (inRange(p.date)) periodPurchased += p.total_pcs
      }
      for (const si of saleItemsByProduct.get(pid) ?? []) {
        const saleDate = salesDateMap.get(String(si.sale_id))
        if (saleDate && inRange(saleDate)) periodSold += si.quantity_pcs
      }
      for (const d of damagesByProduct.get(pid) ?? []) {
        if (inRange(d.date)) periodDamaged += d.total_pcs
      }
      for (const pr of purchaseReturnsByProduct.get(pid) ?? []) {
        if (inRange(pr.date)) periodPurRet += pr.total_pcs
      }
      for (const sr of salesReturnsByProduct.get(pid) ?? []) {
        if (sr.restock && inRange(sr.date)) periodSalesRet += sr.total_pcs
      }

      // ---- Backward reconciliation ----
      // In All Time mode, the in-period movements ARE the full cumulative
      // totals (because `inRange` returns true for all dates when fromDate
      // and toDate are empty). So `periodPurchased = totalPurchased`, etc.
      // We compute the TRUE initial opening stock so that for EVERY row:
      //   Opening + Purchased − Sold − Dmg/Ret === Closing
      // holds 100% accurately (no more "0 + 400 − 683 vs Closing" mismatch).
      //
      // Formula (derived by reversing the live stock from all movements):
      //   initialOpening = liveStockPcs
      //                   − totalPurchased
      //                   + totalSold
      //                   + totalDamaged
      //                   + totalPurRet
      //                   − totalSalesRet
      //
      // In date-range mode, the same formula applies but with post-period
      // and in-period movements split — closingAtToDate reverses post-period
      // movements from live, then openingAtFromDate reverses in-period
      // movements from closingAtToDate.
      let closingAtToDate: number
      let openingAtFromDate: number
      if (isAllTime) {
        // All Time: closing = live stock. Opening = reverse all cumulative
        // movements. In All Time, period* === total* and post* = 0, so the
        // general formula simplifies to:
        //   openingAtFromDate = liveStockPcs − periodPurchased + periodSold
        //                     + periodDamaged + periodPurRet − periodSalesRet
        // (which equals liveStockPcs − totalPurchased + totalSold + totalDamaged
        //  + totalPurRet − totalSalesRet since post* = 0).
        closingAtToDate = liveStockPcs
        openingAtFromDate =
          liveStockPcs -
          periodPurchased +
          periodSold +
          periodDamaged +
          periodPurRet -
          periodSalesRet
      } else {
        closingAtToDate =
          liveStockPcs -
          postPurchased +
          postSold +
          postDamaged +
          postPurRet -
          postSalesRet
        openingAtFromDate =
          closingAtToDate -
          periodPurchased +
          periodSold +
          periodDamaged +
          periodPurRet -
          periodSalesRet
      }

      const purchaseRatePerPiece = getPurchaseRatePerPiece(row.product)
      // ---- Exact stock valuation via Decimal (ROUND_HALF_UP, 2dp) ----
      // stockValue = closing_at_to_date × purchaseRatePerPiece, rounded
      // cleanly to 2 decimal places so ₹2.9166… × 240 = ₹700.00 (not
      // ₹699.9999999999999 via native float multiply).
      const stockValue = new Decimal(closingAtToDate)
        .times(purchaseRatePerPiece)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        .toNumber()
      const closingOuter = cf > 1 ? Math.trunc(closingAtToDate / cf) : 0
      const closingLoosePcs = cf > 1 ? closingAtToDate - closingOuter * cf : closingAtToDate

      return {
        ...row,
        post_purchased_pcs: postPurchased,
        post_sold_pcs: postSold,
        post_damaged_pcs: postDamaged,
        post_purchase_returned_pcs: postPurRet,
        post_sales_returned_pcs: postSalesRet,
        period_purchased_pcs: periodPurchased,
        period_sold_pcs: periodSold,
        period_damaged_pcs: periodDamaged,
        period_purchase_returned_pcs: periodPurRet,
        period_sales_returned_pcs: periodSalesRet,
        closing_at_to_date: closingAtToDate,
        opening_at_from_date: openingAtFromDate,
        period_dmg_ret_pcs: periodDamaged + periodPurRet,
        stock_value: stockValue,
        closing_outer: closingOuter,
        closing_loose_pcs: closingLoosePcs,
      }
    })
  }, [inventory, purchasesByProduct, saleItemsByProduct, damagesByProduct,
      purchaseReturnsByProduct, salesReturnsByProduct, salesDateMap,
      fromDate, toDate, isAllTime])

  // ---- Auto-populated dropdown options ----
  const companies = useMemo(() => {
    const set = new Set<string>()
    ;(inventory ?? []).forEach((r) => {
      const name = (r.product.company_name ?? '').trim()
      if (name) set.add(name)
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [inventory])

  const categories = useMemo(() => {
    const set = new Set<string>()
    ;(inventory ?? []).forEach((r) => {
      const name = (r.product.category ?? '').trim()
      if (name) set.add(name)
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [inventory])

  // ---- Real-time search ----
  const searched = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return dayWiseRows
    return dayWiseRows.filter(
      (row) =>
        row.product.name.toLowerCase().includes(q) ||
        row.product.sku.toLowerCase().includes(q) ||
        row.product.hsn_code.toLowerCase().includes(q) ||
        (row.product.company_name ?? '').toLowerCase().includes(q)
    )
  }, [dayWiseRows, search])

  // ---- Apply dropdown filters ----
  const dropdownFiltered = useMemo(() => {
    const companyKey = companyFilter !== 'all' ? companyFilter.trim().toLowerCase() : 'all'
    const categoryKey = categoryFilter !== 'all' ? categoryFilter.trim().toLowerCase() : 'all'
    return searched.filter((row) => {
      if (companyKey !== 'all') {
        const rowCompany = (row.product.company_name ?? '').trim().toLowerCase()
        if (rowCompany !== companyKey) return false
      }
      if (categoryKey !== 'all') {
        const rowCategory = (row.product.category ?? '').trim().toLowerCase()
        if (rowCategory !== categoryKey) return false
      }
      if (typeFilter === 'packaged' && Boolean(row.product.is_loose)) return false
      if (typeFilter === 'loose' && !Boolean(row.product.is_loose)) return false
      // Stock Status filter uses closing_at_to_date (period-corrected):
      if (stockStatusFilter === 'in' && !(row.closing_at_to_date > 0)) return false
      if (stockStatusFilter === 'low' &&
          !(row.closing_at_to_date > 0 && row.closing_at_to_date <= LOW_STOCK_THRESHOLD))
        return false
      if (stockStatusFilter === 'out' && !(row.closing_at_to_date <= 0)) return false
      if (stockStatusFilter === 'negative' && !(row.closing_at_to_date < 0)) return false
      return true
    })
  }, [searched, companyFilter, categoryFilter, typeFilter, stockStatusFilter])

  // ---- Apply FEFO/shelf-life tab ----
  const filtered = useMemo(() => {
    switch (tab) {
      case 'near-expiry':
        return dropdownFiltered.filter(
          (r) =>
            r.days_until_expiry != null &&
            r.days_until_expiry >= 0 &&
            r.days_until_expiry <= 30
        )
      case 'expired':
        return dropdownFiltered.filter(
          (r) => r.days_until_expiry != null && r.days_until_expiry < 0
        )
      case 'damaged-stock':
        return dropdownFiltered.filter((r) => r.store_damaged_pcs > 0)
      case 'all':
      default:
        return dropdownFiltered
    }
  }, [dropdownFiltered, tab])

  const tabCounts = useMemo(
    () => ({
      all: dropdownFiltered.length,
      nearExpiry: dropdownFiltered.filter(
        (r) =>
          r.days_until_expiry != null &&
          r.days_until_expiry >= 0 &&
          r.days_until_expiry <= 30
      ).length,
      expired: dropdownFiltered.filter(
        (r) => r.days_until_expiry != null && r.days_until_expiry < 0
      ).length,
      damagedStock: dropdownFiltered.filter((r) => r.store_damaged_pcs > 0).length,
    }),
    [dropdownFiltered]
  )

  // ---- Summary totals (reflect the FILTERED list) ----
  // Uses Decimal for the stockValue accumulation so the total inventory
  // valuation is exact (no float drift from summing 100s of rows).
  const totals = useMemo(() => {
    const stockValueDecimal = new Decimal(0)
    const acc = filtered.reduce(
      (acc, row) => {
        acc.openingPcs += row.opening_at_from_date
        acc.purchasedPcs += row.period_purchased_pcs
        acc.soldPcs += row.period_sold_pcs
        acc.dmgRetPcs += row.period_dmg_ret_pcs
        acc.closingPcs += row.closing_at_to_date
        acc.closingOuter += row.closing_outer
        // Accumulate stock value via Decimal — the per-row stock_value is
        // already 2dp rounded, but summing many 2dp numbers in JS float can
        // still drift (0.1 + 0.2 = 0.30000000000000004). Decimal keeps the
        // total auditor-clean.
        stockValueDecimal.plus(row.stock_value)
        acc.lowStock += row.closing_at_to_date <= LOW_STOCK_THRESHOLD ? 1 : 0
        acc.nearExpiry +=
          row.days_until_expiry != null &&
          row.days_until_expiry >= 0 &&
          row.days_until_expiry <= 30
            ? 1
            : 0
        acc.expired +=
          row.days_until_expiry != null && row.days_until_expiry < 0 ? 1 : 0
        acc.storeDamagedPcs += row.store_damaged_pcs
        return acc
      },
      {
        openingPcs: 0,
        purchasedPcs: 0,
        soldPcs: 0,
        dmgRetPcs: 0,
        closingPcs: 0,
        closingOuter: 0,
        stockValue: 0,
        lowStock: 0,
        nearExpiry: 0,
        expired: 0,
        storeDamagedPcs: 0,
      }
    )
    // The Decimal accumulator is mutated in-place inside reduce; extract the
    // final value. We use a fresh Decimal for each reduce call.
    let svAcc = new Decimal(0)
    for (const row of filtered) {
      svAcc = svAcc.plus(row.stock_value)
    }
    acc.stockValue = svAcc.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
    return acc
  }, [filtered])

  // ---- Clear Filters ----
  const hasActiveFilters =
    search.trim() !== '' ||
    companyFilter !== 'all' ||
    categoryFilter !== 'all' ||
    stockStatusFilter !== 'all' ||
    typeFilter !== 'all'

  const clearFilters = () => {
    setSearch('')
    setCompanyFilter('all')
    setCategoryFilter('all')
    setStockStatusFilter('all')
    setTypeFilter('all')
  }

  // ---- Date range label for display + print ----
  const dateRangeLabel = useMemo(() => {
    if (isAllTime) return 'All-Time Cumulative'
    if (fromDate === toDate) return formatDate(fromDate)
    return `${formatDate(fromDate)} to ${formatDate(toDate)}`
  }, [fromDate, toDate, isAllTime])

  // ---- CSV export (day-wise columns) ----
  const exportCsv = () => {
    const rows: (string | number)[][] = [
      [`Day-Wise Inventory Stock Report — ${dateRangeLabel}`],
      [`Generated: ${todayISO()}`, `Company: ${companyFilter === 'all' ? 'All Companies' : companyFilter}`],
      [],
      [
        'SKU',
        'Product Name',
        'Company',
        'Pack Size',
        'Conversion',
        'Opening (Pcs)',
        'Purchased (+)',
        'Sold (-)',
        'Dmg/Ret (Pcs)',
        'Closing (Pcs)',
        'Closing (Outer)',
        'Stock Value (₹)',
      ],
      ...filtered.map((r) => [
        r.product.sku,
        r.product.name,
        r.product.company_name,
        r.product.pack_size || '',
        `${r.product.conversion_factor} ${r.product.base_unit}/${r.product.outer_unit}`,
        r.opening_at_from_date,
        r.period_purchased_pcs,
        r.period_sold_pcs,
        r.period_dmg_ret_pcs,
        r.closing_at_to_date,
        r.closing_outer,
        r.stock_value.toFixed(2),
      ]),
      [],
      [
        'TOTAL',
        '', '', '', '',
        totals.openingPcs,
        totals.purchasedPcs,
        totals.soldPcs,
        totals.dmgRetPcs,
        totals.closingPcs,
        totals.closingOuter,
        totals.stockValue.toFixed(2),
      ],
    ]
    downloadCSV(`inventory-${todayISO()}`, rows)
    toast({ title: 'CSV downloaded', description: `${filtered.length} rows` })
  }

  // ---- Print / Save PDF (A4 Landscape, company-grouped) ----
  const printReport = () => {
    if (filtered.length === 0) {
      toast({ title: 'Nothing to print', variant: 'destructive' })
      return
    }
    const html = buildInventoryPrintHtml(filtered, totals, {
      storeName: settings?.store_name || 'Matri Enterprise',
      storeAddress: settings?.address || '',
      storePhone: settings?.phone || '',
      storeGstin: settings?.gstin || '',
      dateRangeLabel,
      companyFilter: companyFilter === 'all' ? 'All Companies' : companyFilter,
    })
    const css = buildInventoryPrintCss()
    printInvoiceInIframe(html, css)
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Inventory · Real-time Stock Ledger"
        description="Live stock position with day-wise movement analysis and company-wise PDF reports."
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              onClick={async () => {
                // Confirm before recomputing — this writes to every product
                // row whose stock drifted, and queues sync updates.
                const ok = await confirm({
                  title: 'Recalculate Stock from Ledger?',
                  description:
                    'This recomputes every product\'s opening_stock_pcs from the net ledger math ' +
                    '(purchased − sold − godownDamaged − purchaseReturned + salesReturned). ' +
                    'Products whose computed stock differs from the current value will be ' +
                    'updated and queued for sync to Turso. Negative stock is preserved ' +
                    '(NOT clamped to 0) so "sell-first, buy-later" workflows stay accurate.',
                  confirmLabel: 'Recalculate',
                })
                if (!ok) return
                try {
                  const { InventoryService } = await import('@/lib/services/repository')
                  const result = await InventoryService.reconcileAllProductStock()
                  toast({
                    title: result.repairedCount > 0 ? 'Stock recalculated' : 'Stock already accurate',
                    description: result.repairedCount > 0
                      ? `Repaired ${result.repairedCount} of ${result.totalProducts} product(s). Queued for sync.`
                      : `All ${result.totalProducts} product(s) are accurate.`,
                  })
                } catch (e) {
                  toast({ title: 'Recalculate failed', description: String(e), variant: 'destructive' })
                }
              }}
              title="Recompute all product stock from net ledger math (purchased - sold - damaged + returns)"
            >
              <RefreshCw className="mr-1 h-4 w-4" /> Recalculate Stock
            </Button>
            <Button variant="outline" onClick={printReport} title="Print / Save PDF (A4 Landscape)">
              <Printer className="mr-1 h-4 w-4" /> Print / Save PDF
            </Button>
            <Button variant="outline" onClick={exportCsv}>
              <Download className="mr-1 h-4 w-4" /> Export CSV
            </Button>
          </div>
        }
      />

      {/* ---- Date Filter Bar ---- */}
      <Card>
        <CardContent className="p-3">
          <div className="flex flex-wrap items-center gap-2">
            <CalendarDays className="h-4 w-4 text-muted-foreground" />
            <span className="text-xs font-medium text-muted-foreground">Date Range:</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant={datePreset === 'today' ? 'default' : 'outline'}
                size="sm"
                className="h-7 text-xs"
                onClick={() => setDatePreset('today')}
              >
                Today
              </Button>
              <Button
                variant={datePreset === 'yesterday' ? 'default' : 'outline'}
                size="sm"
                className="h-7 text-xs"
                onClick={() => setDatePreset('yesterday')}
              >
                Yesterday
              </Button>
              <Button
                variant={datePreset === 'this-month' ? 'default' : 'outline'}
                size="sm"
                className="h-7 text-xs"
                onClick={() => setDatePreset('this-month')}
              >
                This Month
              </Button>
              <Button
                variant={datePreset === 'all-time' ? 'default' : 'outline'}
                size="sm"
                className="h-7 text-xs"
                onClick={() => setDatePreset('all-time')}
              >
                All Time
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                type="date"
                value={fromDate}
                onChange={(e) => {
                  setFromDate(e.target.value)
                  setDatePreset('custom')
                }}
                className="h-8 w-[150px] text-xs"
                title="From Date"
              />
              <span className="text-xs text-muted-foreground">→</span>
              <Input
                type="date"
                value={toDate}
                onChange={(e) => {
                  setToDate(e.target.value)
                  setDatePreset('custom')
                }}
                className="h-8 w-[150px] text-xs"
                title="To Date"
              />
            </div>
            <span className="ml-auto rounded-md bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
              {dateRangeLabel}
            </span>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 xl:grid-cols-6">
        <StatCard label="Total SKUs" value={String(filtered.length)} />
        <StatCard
          label="Opening Pcs"
          value={formatNumber(totals.openingPcs, 0)}
          variant="default"
        />
        <StatCard
          label="Purchased (+)"
          value={formatNumber(totals.purchasedPcs, 0)}
          variant="success"
        />
        <StatCard
          label="Sold (−)"
          value={formatNumber(totals.soldPcs, 0)}
          variant="danger"
        />
        <StatCard
          label="Dmg/Ret"
          value={formatNumber(totals.dmgRetPcs, 0)}
          variant="warning"
        />
        <StatCard
          label="Closing Pcs"
          value={formatNumber(totals.closingPcs, 0)}
          variant="info"
        />
        <StatCard
          label="Closing Outer"
          value={formatNumber(totals.closingOuter, 0)}
          variant="info"
        />
        <StatCard label="Stock Value" value={formatINR(totals.stockValue)} />
        <StatCard
          label="Near Expiry ≤30d"
          value={String(totals.nearExpiry)}
          variant={totals.nearExpiry > 0 ? 'warning' : 'default'}
        />
        <StatCard
          label="Expired SKUs"
          value={String(totals.expired)}
          variant={totals.expired > 0 ? 'danger' : 'default'}
        />
      </div>

      {totals.storeDamagedPcs > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-4 py-2 text-sm text-blue-800">
          <Skull className="h-4 w-4" />
          <span>
            <strong>Damaged Stock (Store):</strong>{' '}
            {formatNumber(totals.storeDamagedPcs, 0)} Pcs across{' '}
            {filtered.filter((r) => r.store_damaged_pcs > 0).length} SKU(s).
          </span>
        </div>
      )}

      {totals.lowStock > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">
          <AlertTriangle className="h-4 w-4" />
          {totals.lowStock} SKU{totals.lowStock > 1 ? 's are' : ' is'} running low (≤ {LOW_STOCK_THRESHOLD} Pcs).
        </div>
      )}

      <Card>
        <CardContent className="p-4">
          {/* ---- Filter-Wise Toolbar ---- */}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] max-w-md flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search by Product Name, SKU, or HSN Code"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9"
              />
            </div>

            <Select value={companyFilter} onValueChange={setCompanyFilter}>
              <SelectTrigger className="h-9 w-[160px]">
                <SelectValue placeholder="Company / Brand" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Companies</SelectItem>
                {companies.map((c) => (
                  <SelectItem key={c} value={c}>{c}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="h-9 w-[150px]">
                <SelectValue placeholder="Category" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Categories</SelectItem>
                {categories.map((c) => (
                  <SelectItem key={c} value={c}>{c}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={stockStatusFilter}
              onValueChange={(v) => setStockStatusFilter(v as StockStatusFilter)}
            >
              <SelectTrigger className="h-9 w-[150px]">
                <SelectValue placeholder="Stock Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Stock</SelectItem>
                <SelectItem value="in">In Stock (&gt; 0)</SelectItem>
                <SelectItem value="low">Low Stock (≤ 10)</SelectItem>
                <SelectItem value="out">Out of Stock (≤ 0)</SelectItem>
                <SelectItem value="negative">Negative Stock (&lt; 0)</SelectItem>
              </SelectContent>
            </Select>

            <Select
              value={typeFilter}
              onValueChange={(v) => setTypeFilter(v as TypeFilter)}
            >
              <SelectTrigger className="h-9 w-[120px]">
                <SelectValue placeholder="Type" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Types</SelectItem>
                <SelectItem value="packaged">Packaged</SelectItem>
                <SelectItem value="loose">Loose</SelectItem>
              </SelectContent>
            </Select>

            <Button
              variant="outline"
              size="sm"
              className="h-9"
              onClick={clearFilters}
              disabled={!hasActiveFilters}
            >
              <X className="mr-1 h-3.5 w-3.5" /> Clear Filters
            </Button>
          </div>

          {/* ---- FEFO tabs ---- */}
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as InvTab)}
            className="mb-3"
          >
            <TabsList>
              <TabsTrigger value="all">All ({tabCounts.all})</TabsTrigger>
              <TabsTrigger value="near-expiry">
                Near Expiry ≤30d ({tabCounts.nearExpiry})
              </TabsTrigger>
              <TabsTrigger value="expired">
                Expired ({tabCounts.expired})
              </TabsTrigger>
              <TabsTrigger value="damaged-stock">
                Damaged Stock ({tabCounts.damagedStock})
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {inventory === undefined ? (
            <TableSkeleton rows={6} cols={11} />
          ) : filtered.length === 0 ? (
            <SmartEmptyState
              totalUnfilteredCount={(inventory ?? []).length}
              filteredCount={0}
              isLoading={inventory === undefined}
              icon={<Warehouse className="h-6 w-6" />}
              entityName="products"
              onReset={clearFilters}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead className="text-xs">SKU</TableHead>
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs">Pack Size</TableHead>
                    <TableHead className="text-xs">Conv.</TableHead>
                    <TableHead className="text-right text-xs">Opening (Pcs)</TableHead>
                    <TableHead className="text-right text-xs">Purchased (+)</TableHead>
                    <TableHead className="text-right text-xs">Sold (−)</TableHead>
                    <TableHead className="text-right text-xs">Dmg/Ret</TableHead>
                    <TableHead className="text-right text-xs">Closing (Pcs)</TableHead>
                    <TableHead className="text-right text-xs">Closing (Outer)</TableHead>
                    <TableHead className="text-right text-xs">Stock Value (₹)</TableHead>
                    <TableHead className="text-xs">Expiry (FEFO)</TableHead>
                    <TableHead className="text-right text-xs">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((r) => {
                    const closing = r.closing_at_to_date
                    const isNegative = closing < 0
                    const isZero = closing === 0
                    const low = closing > 0 && closing <= LOW_STOCK_THRESHOLD
                    // ---- Integer Gram & Dynamic Unit Display ----
                    // For loose (weight-based) products, display stock
                    // quantities using formatGramsToKgGm() which converts
                    // the base-unit Kg value to integer Grams first, then
                    // formats as "X Kg Y Gm" — no fractional float drift.
                    // For packaged (piece-based) products, display using the
                    // product's dynamic conversion_factor (Outer + Loose Pcs).
                    const isLoose = Boolean(r.product.is_loose)
                    const fmtStock = (val: number): string => {
                      if (isLoose) {
                        // base_unit is Kg; convert to Grams for integer display
                        const grams = toBaseGrams(val, 'Kg')
                        return formatGramsToKgGm(grams)
                      }
                      return formatNumber(val, 0)
                    }
                    return (
                      <TableRow
                        key={r.product.id}
                        className={
                          isNegative
                            ? 'bg-red-50/60'
                            : isZero
                              ? 'bg-amber-50/50'
                              : low
                                ? 'bg-amber-50/30'
                                : ''
                        }
                      >
                        <TableCell className="font-mono text-xs">
                          {r.product.sku}
                        </TableCell>
                        <TableCell>
                          <div className="text-sm font-medium">
                            {r.product.name}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {r.product.company_name} · HSN {r.product.hsn_code}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs">
                          {r.product.pack_size || '—'}
                        </TableCell>
                        <TableCell className="text-xs">
                          1 {r.product.outer_unit} ={' '}
                          {formatNumber(r.product.conversion_factor, 0)}{' '}
                          {r.product.base_unit}
                        </TableCell>
                        <TableCell className="text-right text-xs text-muted-foreground">
                          {fmtStock(r.opening_at_from_date)}
                        </TableCell>
                        <TableCell className="text-right text-xs text-emerald-600">
                          +{fmtStock(r.period_purchased_pcs)}
                        </TableCell>
                        <TableCell className="text-right text-xs text-red-600">
                          −{fmtStock(r.period_sold_pcs)}
                        </TableCell>
                        <TableCell className="text-right text-xs text-amber-600">
                          {r.period_dmg_ret_pcs > 0
                            ? fmtStock(r.period_dmg_ret_pcs)
                            : '—'}
                        </TableCell>
                        <TableCell
                          className={`text-right text-xs font-semibold ${
                            isNegative ? 'text-red-600' : ''
                          }`}
                        >
                          {fmtStock(closing)}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          {r.closing_outer > 0 ? (
                            <span>
                              {formatNumber(r.closing_outer, 0)} {r.product.outer_unit}
                              {r.closing_loose_pcs > 0 && (
                                <span className="text-muted-foreground">
                                  {' '}+ {formatNumber(r.closing_loose_pcs, 0)} {r.product.base_unit}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          {formatINR(r.stock_value)}
                        </TableCell>
                        <TableCell className="text-xs">
                          <ExpiryBadge
                            expiryDate={r.earliest_expiry_date}
                            daysUntil={r.days_until_expiry}
                          />
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => setEditRow(r)}
                          >
                            <Pencil className="mr-1 h-3 w-3" /> Edit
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

      {/* ---- Safe Quick Edit Modal ---- */}
      <QuickEditModal
        row={editRow}
        open={editRow !== null}
        onOpenChange={(v) => {
          if (!v) setEditRow(null)
        }}
      />
    </div>
  )
}

// ----------------------------------------------------------------------------
// Quick Edit Modal — Safe Inventory Adjustment
// ----------------------------------------------------------------------------
// Lets the user update three things on a product:
//   1. Actual Physical Stock (entered as Outer + Pcs for packaged, or a direct
//      count in base_unit for loose items).
//   2. Purchase Rate (per Outer Unit — Bag/Peti for packaged, or per Kg/Gm
//      for loose items).
//   3. Selling Rate (per Outer Unit — Bag/Peti for packaged, or per Kg/Gm
//      for loose items).
//
// Stock adjustment semantics (the "safe" part):
//   The InventoryService treats `product.opening_stock_pcs` as the LIVE
//   running balance (closing_pcs === product.opening_stock_pcs). To make the
//   closing stock match a freshly counted physical value WITHOUT touching any
//   historical purchase / sale / damage record, we apply the delta to
//   opening_stock_pcs:
//
//     newStockPcs    = outerCount * cf + pcsCount     (packaged)
//                  |  = looseCount                     (loose)
//     delta          = newStockPcs - row.closing_pcs
//     updatedOpening = product.opening_stock_pcs + delta
//
//   After save, ProductService.update persists opening_stock_pcs. The
//   Inventory service recomputes on the next render: closing_pcs = new
//   opening = newStockPcs. All purchase / sale / damage history is 100%
//   intact — only the running balance shifts.
//
// Rate adjustment semantics:
//   The user enters the per-Outer purchase & selling rates. We convert the
//   selling rate to per-piece (`selling_rate_per_piece = sellingRateOuter /
//   cf`) before calling ProductService.update, because ProductService.update
//   treats `selling_rate_per_piece` as the primary input and derives the
//   per-outer value from it. ProductService.update then:
//     - recomputes purchase_rate_per_piece = purchase_rate_per_outer_unit / cf
//     - recomputes selling_rate_per_outer_unit = selling_rate_per_piece * cf
//     - syncs legacy aliases (purchase_rate, sales_rate, *_per_pcs)
//     - marks the row isSynced = false  → queued for Turso push
//     - calls scheduleSync('products') to trigger the background push
//
//   The Dexie live query (useInventory) auto-refreshes the table immediately
//   after the Dexie write commits — no manual refetch needed.
// ----------------------------------------------------------------------------

function QuickEditModal({
  row,
  open,
  onOpenChange,
}: {
  row: InventoryRow | null
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const { toast } = useToast()
  const confirm = useConfirm()
  const [outerCount, setOuterCount] = useState<number>(0)
  const [pcsCount, setPcsCount] = useState<number>(0)
  const [looseCount, setLooseCount] = useState<number>(0)
  const [purchaseRateOuter, setPurchaseRateOuter] = useState<number>(0)
  const [sellingRateOuter, setSellingRateOuter] = useState<number>(0)
  const [saving, setSaving] = useState<boolean>(false)

  // Reset the form whenever a new row is opened (or the modal closes).
  useEffect(() => {
    if (!row) return
    const isLoose = Boolean(row.product.is_loose)
    const cf = isLoose ? 1 : Number(row.product.conversion_factor) || 1
    const safeCf = cf > 0 ? cf : 1
    if (isLoose) {
      setLooseCount(Number(row.closing_pcs) || 0)
      setOuterCount(0)
      setPcsCount(0)
    } else {
      const total = Number(row.closing_pcs) || 0
      const outer = Math.floor(total / safeCf)
      setOuterCount(outer)
      setPcsCount(total - outer * safeCf)
      setLooseCount(0)
    }
    setPurchaseRateOuter(Number(getPurchaseRatePerOuterUnit(row.product)) || 0)
    setSellingRateOuter(Number(getSellingRatePerOuterUnit(row.product)) || 0)
  }, [row])

  if (!row) return null

  const product = row.product
  const isLoose = Boolean(product.is_loose)
  const cf = isLoose ? 1 : Number(product.conversion_factor) || 1
  const safeCf = cf > 0 ? cf : 1

  // New physical stock in base units (Pcs / Kg / Gm)
  const newStockPcs = isLoose
    ? Number(looseCount) || 0
    : (Number(outerCount) || 0) * safeCf + (Number(pcsCount) || 0)

  const currentStockPcs = Number(row.closing_pcs) || 0
  const delta = newStockPcs - currentStockPcs
  const updatedOpeningStock =
    Number(product.opening_stock_pcs) + delta

  // Live preview of derived per-piece rates — Decimal division for exact math
  const newPurchaseRatePerPiece =
    safeCf > 0
      ? new Decimal(Number(purchaseRateOuter) || 0).div(safeCf).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toNumber()
      : 0
  const newSellingRatePerPiece =
    safeCf > 0
      ? new Decimal(Number(sellingRateOuter) || 0).div(safeCf).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toNumber()
      : 0

  const save = async () => {
    if (!product.id) {
      toast({
        title: 'Cannot save',
        description: 'Product has no id.',
        variant: 'destructive',
      })
      return
    }
    // ---- P0-03: Protect Opening Stock ----
    // If the physical stock count changed from the current calculated value,
    // require an explicit confirmation before overwriting the live
    // opening_stock_pcs. This prevents accidental stock wipes when the user
    // only intended to edit rates / name / GST but the stock inputs were
    // accidentally modified.
    const stockChanged = Math.abs(delta) > 0.001
    if (stockChanged) {
      const ok = await confirm({
        title: 'Confirm stock adjustment?',
        description:
          `You are changing the physical stock for "${product.name}" from ` +
          `${isLoose ? formatGramsToKgGm(toBaseGrams(currentStockPcs, 'Kg')) : formatNumber(currentStockPcs, 0) + ' ' + product.base_unit} ` +
          `to ${isLoose ? formatGramsToKgGm(toBaseGrams(newStockPcs, 'Kg')) : formatNumber(newStockPcs, 0) + ' ' + product.base_unit} ` +
          `(delta: ${delta > 0 ? '+' : ''}${isLoose ? formatGramsToKgGm(toBaseGrams(delta, 'Kg')) : formatNumber(delta, 0) + ' ' + product.base_unit}). ` +
          `This applies a delta to the live opening_stock_pcs field. ` +
          `Historical purchases, sales, and damages stay 100% intact. ` +
          `If you only meant to edit rates, click Cancel and set the stock ` +
          `fields back to the current value.`,
        confirmLabel: 'Adjust Stock',
      })
      if (!ok) return
    }
    setSaving(true)
    try {
      // Build a minimal patch. ProductService.update handles:
      //   - P0-03: only touches opening_stock_pcs when the caller explicitly
      //     includes it in the patch (which we always do here — the Quick
      //     Edit modal is the explicit stock-adjustment path). Rate/GST/name
      //     edits from ProductMaster don't include it, so they never wipe stock.
      //   - rate recompute (purchase_rate_per_outer_unit is in the trigger
      //     list; selling_rate_per_piece is in the trigger list)
      //   - legacy alias sync (purchase_rate, sales_rate, *_per_pcs)
      //   - isSynced = false  (queued for Turso push)
      //   - scheduleSync('products')
      const patch: Partial<Product> = {
        opening_stock_pcs: updatedOpeningStock,
        purchase_rate_per_outer_unit: Number(purchaseRateOuter) || 0,
        // Pass the per-piece selling rate so ProductService.update can
        // recompute the per-outer value + legacy aliases consistently.
        selling_rate_per_piece: newSellingRatePerPiece,
      }
      await ProductService.update(product.id, patch)
      toast({
        title: 'Inventory updated',
        description: `${product.name} — stock adjusted to ${
          isLoose
            ? formatGramsToKgGm(toBaseGrams(newStockPcs, 'Kg'))
            : formatNumber(newStockPcs, 0) + ' ' + product.base_unit
        }; rates refreshed.`,
      })
      onOpenChange(false)
    } catch (e) {
      toast({
        title: 'Update failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setSaving(false)
    }
  }

  const rateUnit = isLoose ? product.base_unit : product.outer_unit
  const stockDecimals = isLoose ? 3 : 0

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Quick Edit · {product.name}</DialogTitle>
        </DialogHeader>

        {/* ---- Product context strip ---- */}
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              <strong>SKU:</strong>{' '}
              <span className="font-mono">{product.sku}</span>
            </span>
            <span>
              <strong>Company:</strong> {product.company_name}
            </span>
            {product.category && (
              <span>
                <strong>Category:</strong> {product.category}
              </span>
            )}
            <span>
              <strong>Type:</strong> {isLoose ? 'Loose' : 'Packaged'}
            </span>
            <span>
              <strong>HSN:</strong>{' '}
              <span className="font-mono">{product.hsn_code}</span>
            </span>
            <span>
              <strong>CF:</strong> 1 {product.outer_unit} ={' '}
              {formatNumber(cf, 0)} {product.base_unit}
            </span>
          </div>
        </div>

        {/* ---- Actual Physical Stock section ---- */}
        <div className="space-y-2">
          <div className="text-sm font-semibold">Actual Physical Stock</div>

          {isLoose ? (
            <Field label={`Physical Count (in ${product.base_unit})`}>
              <Input
                type="number"
                step="0.001"
                min={0}
                value={looseCount}
                onChange={(e) => setLooseCount(Number(e.target.value))}
              />
            </Field>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Field label={`Outer Count (in ${product.outer_unit})`}>
                <Input
                  type="number"
                  min={0}
                  value={outerCount}
                  onChange={(e) => setOuterCount(Number(e.target.value))}
                />
              </Field>
              <Field label={`Loose Pcs (in ${product.base_unit})`}>
                <Input
                  type="number"
                  min={0}
                  value={pcsCount}
                  onChange={(e) => setPcsCount(Number(e.target.value))}
                />
              </Field>
            </div>
          )}

          {/* Delta info panel */}
          <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Current calculated:{' '}
                <strong>
                  {isLoose
                    ? formatGramsToKgGm(toBaseGrams(currentStockPcs, 'Kg'))
                    : `${formatNumber(currentStockPcs, 0)} ${product.base_unit}`}
                </strong>
              </span>
              <span>
                New physical:{' '}
                <strong>
                  {isLoose
                    ? formatGramsToKgGm(toBaseGrams(newStockPcs, 'Kg'))
                    : `${formatNumber(newStockPcs, 0)} ${product.base_unit}`}
                </strong>
              </span>
              <span>
                Delta:{' '}
                <strong
                  className={
                    delta === 0
                      ? 'text-muted-foreground'
                      : delta > 0
                        ? 'text-emerald-700'
                        : 'text-red-700'
                  }
                >
                  {delta > 0 ? '+' : ''}
                  {isLoose
                    ? formatGramsToKgGm(toBaseGrams(delta, 'Kg'))
                    : `${formatNumber(delta, 0)} ${product.base_unit}`}
                </strong>
              </span>
            </div>
            <div className="mt-1 text-[10px] opacity-80">
              Applied as a delta to <code>opening_stock_pcs</code> (
              {isLoose
                ? formatGramsToKgGm(toBaseGrams(Number(product.opening_stock_pcs) || 0, 'Kg'))
                : `${formatNumber(Number(product.opening_stock_pcs) || 0, 0)} ${product.base_unit}`}{' → '}
              {isLoose
                ? formatGramsToKgGm(toBaseGrams(updatedOpeningStock, 'Kg'))
                : `${formatNumber(updatedOpeningStock, 0)} ${product.base_unit}`}
              ). Historical purchases, sales, and damages stay 100% intact.
            </div>
          </div>
        </div>

        {/* ---- Rates section ---- */}
        <div className="space-y-2">
          <div className="text-sm font-semibold">Rates</div>
          <div className="grid grid-cols-2 gap-3">
            <Field label={`Purchase Rate (per ${rateUnit})`}>
              <Input
                type="number"
                step="0.01"
                min={0}
                value={purchaseRateOuter}
                onChange={(e) => setPurchaseRateOuter(Number(e.target.value))}
              />
            </Field>
            <Field label={`Selling Rate (per ${rateUnit})`}>
              <Input
                type="number"
                step="0.01"
                min={0}
                value={sellingRateOuter}
                onChange={(e) => setSellingRateOuter(Number(e.target.value))}
              />
            </Field>
          </div>
          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
            <div className="opacity-80">
              Auto-derived per-{product.base_unit} rates (saved on submit):
            </div>
            <div className="mt-1 grid grid-cols-2 gap-2">
              <div>
                Purchase / {product.base_unit} ={' '}
                <strong>₹{newPurchaseRatePerPiece.toFixed(4)}</strong>
              </div>
              <div>
                Selling / {product.base_unit} ={' '}
                <strong>₹{newSellingRatePerPiece.toFixed(4)}</strong>
              </div>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save Changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}

// ----------------------------------------------------------------------------
// Expiry badge — color-coded by remaining days
//   < 0         → Expired (red, with AlertTriangle)
//   0 – 7       → Critical (red, with Clock)
//   8 – 30      → Near Expiry (amber, with Clock)
//   31 – 90     → Watch (sky)
//   > 90 / null → plain text or em-dash
// ----------------------------------------------------------------------------

function ExpiryBadge({
  expiryDate,
  daysUntil,
}: {
  expiryDate?: string
  daysUntil?: number
}) {
  if (!expiryDate || daysUntil == null) {
    return <span className="text-muted-foreground">—</span>
  }
  if (daysUntil < 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700">
        <AlertTriangle className="h-3 w-3" />
        Expired {formatDate(expiryDate)}
      </span>
    )
  }
  if (daysUntil <= 7) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700">
        <Clock className="h-3 w-3" />
        {daysUntil}d — {formatDate(expiryDate)}
      </span>
    )
  }
  if (daysUntil <= 30) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
        <Clock className="h-3 w-3" />
        {daysUntil}d — {formatDate(expiryDate)}
      </span>
    )
  }
  if (daysUntil <= 90) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-700">
        {formatDate(expiryDate)}
      </span>
    )
  }
  return (
    <span className="text-muted-foreground">{formatDate(expiryDate)}</span>
  )
}

function StatCard({
  label,
  value,
  variant = 'default',
}: {
  label: string
  value: string
  variant?: 'default' | 'success' | 'info' | 'warning' | 'danger'
}) {
  const styles = {
    default: 'border-border bg-card',
    success: 'border-emerald-200 bg-emerald-50',
    info: 'border-sky-200 bg-sky-50',
    warning: 'border-amber-200 bg-amber-50',
    danger: 'border-red-200 bg-red-50',
  }[variant]
  return (
    <div className={`rounded-md border p-3 ${styles}`}>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 text-base font-semibold lg:text-lg">{value}</div>
    </div>
  )
}

// ----------------------------------------------------------------------------
// Print HTML + CSS builders for the Day-Wise Inventory Stock Report (A4 Landscape)
// ----------------------------------------------------------------------------

interface PrintCtx {
  storeName: string
  storeAddress: string
  storePhone: string
  storeGstin: string
  dateRangeLabel: string
  companyFilter: string
}

function buildInventoryPrintHtml(
  rows: DayWiseRow[],
  totals: {
    openingPcs: number
    purchasedPcs: number
    soldPcs: number
    dmgRetPcs: number
    closingPcs: number
    closingOuter: number
    stockValue: number
  },
  ctx: PrintCtx
): string {
  // ---- Group rows by company ----
  const byCompany = new Map<string, DayWiseRow[]>()
  for (const r of rows) {
    const brand = (r.product.company_name ?? '').trim() || 'Unbranded / Custom'
    let arr = byCompany.get(brand)
    if (!arr) {
      arr = []
      byCompany.set(brand, arr)
    }
    arr.push(r)
  }
  const companyGroups = Array.from(byCompany.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([brand, prows]) => ({ brand, rows: prows }))

  // ---- Build company blocks ----
  const companyBlocks = companyGroups
    .map((g) => {
      const subtotals = g.rows.reduce(
        (acc, r) => {
          acc.opening += r.opening_at_from_date
          acc.purchased += r.period_purchased_pcs
          acc.sold += r.period_sold_pcs
          acc.dmgRet += r.period_dmg_ret_pcs
          acc.closing += r.closing_at_to_date
          acc.outer += r.closing_outer
          acc.value += r.stock_value
          return acc
        },
        { opening: 0, purchased: 0, sold: 0, dmgRet: 0, closing: 0, outer: 0, value: 0 }
      )
      const rowsHtml = g.rows
        .map((r, i) => {
          const closing = r.closing_at_to_date
          const bg = closing < 0 ? '#fee2e2' : closing === 0 ? '#fef3c7' : ''
          const outerDisplay =
            r.closing_outer > 0
              ? `${formatNumber(r.closing_outer, 0)} ${r.product.outer_unit}${
                  r.closing_loose_pcs > 0
                    ? ` + ${formatNumber(r.closing_loose_pcs, 0)} ${r.product.base_unit}`
                    : ''
                }`
              : '—'
          return `
        <tr${bg ? ` style="background:${bg};"` : ''}>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">${i + 1}</td>
          <td style="padding:3px 5px; border:1px solid #000; font-family:monospace; font-size:9px;">${escapeHtml(r.product.sku)}</td>
          <td style="padding:3px 5px; border:1px solid #000;">
            <strong>${escapeHtml(r.product.name)}</strong>
            <div style="font-size:8px; color:#555;">${escapeHtml(r.product.pack_size || '—')}</div>
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center; font-size:9px;">
            1 ${escapeHtml(r.product.outer_unit)} = ${formatNumber(r.product.conversion_factor, 0)} ${escapeHtml(r.product.base_unit)}
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(r.opening_at_from_date, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; color:#047857;">+${formatNumber(r.period_purchased_pcs, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; color:#b91c1c;">−${formatNumber(r.period_sold_pcs, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; color:#b45309;">${r.period_dmg_ret_pcs > 0 ? formatNumber(r.period_dmg_ret_pcs, 0) : '—'}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:700;${closing < 0 ? ' color:#b91c1c;' : ''}">${formatNumber(closing, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-size:9px;">${outerDisplay}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatINR(r.stock_value)}</td>
        </tr>`
        })
        .join('')
      return `
      <tr style="background:#e5e7eb;">
        <td colspan="11" style="padding:4px 6px; border:1px solid #000; font-weight:700; text-transform:uppercase; font-size:11px;">
          ${escapeHtml(g.brand)} <span style="font-weight:400; color:#555;">(${g.rows.length} SKU${g.rows.length === 1 ? '' : 's'})</span>
        </td>
      </tr>
      ${rowsHtml}
      <tr style="background:#f3f4f6; font-weight:600;">
        <td colspan="4" style="padding:3px 5px; border:1px solid #000; text-align:right; font-size:10px; text-transform:uppercase;">Subtotal — ${escapeHtml(g.brand)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.opening, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.purchased, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.sold, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.dmgRet, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.closing, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(subtotals.outer, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatINR(subtotals.value)}</td>
      </tr>`
    })
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Day-Wise Inventory Stock Report — ${escapeHtml(ctx.dateRangeLabel)}</title>
</head>
<body style="font-family: 'Noto Sans', 'Helvetica', sans-serif; color:#000; margin:0; padding:8mm;">
  <div style="text-align:center; margin-bottom:6px;">
    <div style="font-size:9px; font-weight:700; letter-spacing:1px;">DAY-WISE INVENTORY STOCK REPORT</div>
    <div style="font-size:20px; font-weight:800; letter-spacing:1px; margin-top:2px;">${escapeHtml(ctx.storeName)}</div>
    ${ctx.storeAddress ? `<div style="font-size:9px;">${escapeHtml(ctx.storeAddress)}</div>` : ''}
    <div style="font-size:9px;">
      ${ctx.storePhone ? `<strong>Phone:</strong> ${escapeHtml(ctx.storePhone)} &nbsp;·&nbsp;` : ''}
      ${ctx.storeGstin ? `<strong>GSTIN:</strong> <span style="font-family:monospace;">${escapeHtml(ctx.storeGstin)}</span>` : ''}
    </div>
  </div>

  <div style="display:flex; justify-content:space-between; font-size:10px; border:2px solid #000; padding:4px 6px; margin-bottom:6px;">
    <div><strong>Date Range:</strong> ${escapeHtml(ctx.dateRangeLabel)}</div>
    <div><strong>Company:</strong> ${escapeHtml(ctx.companyFilter)}</div>
    <div><strong>Generated:</strong> ${todayISO()}</div>
  </div>

  <!-- KPI Summary Strip -->
  <table style="width:100%; border-collapse:collapse; font-size:10px; margin-bottom:8px;">
    <tr style="background:#e5e7eb; font-weight:700;">
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Total SKUs</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Opening Pcs</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Purchased (+)</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Sold (−)</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Dmg/Ret</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Closing Pcs</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Closing Outer</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">Stock Value (₹)</td>
    </tr>
    <tr style="font-weight:600;">
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">${rows.length}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">${formatNumber(totals.openingPcs, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center; color:#047857;">${formatNumber(totals.purchasedPcs, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center; color:#b91c1c;">${formatNumber(totals.soldPcs, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center; color:#b45309;">${formatNumber(totals.dmgRetPcs, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">${formatNumber(totals.closingPcs, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">${formatNumber(totals.closingOuter, 0)}</td>
      <td style="padding:4px 6px; border:1px solid #000; text-align:center;">${formatINR(totals.stockValue)}</td>
    </tr>
  </table>

  <!-- Main detail table -->
  <table style="width:100%; border-collapse:collapse; font-size:9.5px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:4px 5px; border:1px solid #000; width:24px;">Sl</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:left;">SKU</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:left;">Product Name</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:center;">Conversion</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Opening (Pcs)</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Purchased (+)</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Sold (−)</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Dmg/Ret</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Closing (Pcs)</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Closing (Outer)</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Stock Value (₹)</th>
      </tr>
    </thead>
    <tbody>
      ${companyBlocks || '<tr><td colspan="11" style="padding:8px; text-align:center; border:1px solid #000;">No products match the selected filters.</td></tr>'}
    </tbody>
    <tfoot>
      <tr style="background:#e5e7eb; font-weight:800;">
        <td colspan="4" style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:11px;">GRAND TOTAL</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(totals.openingPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(totals.purchasedPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(totals.soldPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(totals.dmgRetPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:13px;">${formatNumber(totals.closingPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(totals.closingOuter, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:13px;">${formatINR(totals.stockValue)}</td>
      </tr>
    </tfoot>
  </table>

  <div style="margin-top:10mm; display:flex; justify-content:space-between; font-size:9px; color:#555;">
    <div>Printed: ${new Date().toLocaleString()}</div>
    <div style="text-align:center; width:30%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Authorized Signatory</div>
    </div>
  </div>
</body>
</html>`
}

function buildInventoryPrintCss(): string {
  return `
@page {
  size: A4 landscape;
  margin: 10mm;
}
@media print {
  body { padding: 0 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  table { page-break-inside: auto; }
  tr { page-break-inside: avoid; }
  thead { display: table-header-group; }
  tfoot { display: table-footer-group; }
}
`
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
