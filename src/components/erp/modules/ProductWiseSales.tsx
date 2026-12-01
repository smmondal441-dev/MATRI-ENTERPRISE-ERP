'use client'

// ============================================================================
// Product-Wise Monthly Sales Summary — READ-ONLY view over Dexie
// ----------------------------------------------------------------------------
// For each product sold in the selected month, shows:
//   - Product Name, SKU, Company
//   - Total Sold Qty (Outer + Pcs) — e.g. "4 Bag 12 Pcs" using
//     conversion_factor / outer_unit, or direct Kg/Gm for loose items
//   - Total Sold (Pcs) — exact total pieces across all bills in that month
//   - Bill Count — how many bills included this product
//   - Total Sales Value & Total Profit
//
// Clicking/expanding a product row shows which invoices (Invoice No, Date,
// Customer, Qty) made up that monthly total.
//
// Toolbar:
//   - Month dropdown (default: current month, plus "All Months")
//   - Company / Brand dropdown (auto-populated from products' company_name)
//   - Product search box (Name or SKU)
//   - CSV Export button
//
// STRICTLY READ-ONLY: reads non-deleted sales + sale_items + products via
// useLiveQuery hooks. No Dexie schema change, no sync change, no writes.
// ============================================================================

import { useState, useMemo, Fragment } from 'react'
import { useSales, useAllSaleItems, useProducts, useSalesReturns } from '@/lib/hooks/use-erp'
import {
  formatINR,
  formatNumber,
  formatDate,
  downloadCSV,
} from '@/lib/utils/format'
import type { Sale, SaleItem, Product, SalesReturn } from '@/lib/db/dexie'
import { PageHeader, EmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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
import {
  PackageSearch,
  ChevronDown,
  ChevronRight,
  Search,
  Download,
  Receipt,
  Undo2,
} from 'lucide-react'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

/** One invoice that contributed to a product's monthly gross total. */
interface InvoiceLine {
  invoice_no: string
  date: string
  customer_name: string
  quantity_pcs: number
  rate: number
  total: number
  item_profit: number
  sale_id: number
}

/** One sales return that deducted from a product's monthly net total. */
interface ReturnLine {
  return_no: string
  date: string
  customer_name: string
  quantity_pcs: number
  total: number
  return_id: number
  reason?: string
}

/** Aggregated per-product row for the selected month. */
interface ProductAgg {
  product: Product
  // Gross (from sale_items)
  grossPcs: number
  grossValue: number
  grossProfit: number
  // Sales returns (deducted)
  returnPcs: number
  returnValue: number
  // Net = Gross − Returns
  netPcs: number
  netValue: number
  netProfit: number
  // Counts
  billCount: number
  returnCount: number
  // Detail rows for the expanded view
  invoices: InvoiceLine[]
  returns: ReturnLine[]
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/**
 * Normalize a sale's business date to a "YYYY-MM" bucket key.
 * Falls back to created_at when `date` is missing, and to "unknown" when
 * neither is parseable.
 */
function monthKeyOf(sale: Sale): string {
  const raw = (sale.date || '').slice(0, 10)
  let m = raw.match(/^(\d{4})-(\d{1,2})/)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`
  const created = (sale.created_at || '').slice(0, 10)
  m = created.match(/^(\d{4})-(\d{1,2})/)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`
  return 'unknown'
}

/** "2026-11" → "November 2026"; "unknown" → "Unknown Date". */
function monthLabel(key: string): string {
  const m = key.match(/^(\d{4})-(\d{2})$/)
  if (!m) return 'Unknown Date'
  const monthName = MONTHS[parseInt(m[2], 10) - 1] ?? ''
  return `${monthName} ${m[1]}`
}

/** Current month as "YYYY-MM". */
function currentMonthKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/**
 * Normalize a sales return's business date to a "YYYY-MM" bucket key.
 * SalesReturn has a `date` field (YYYY-MM-DD) and a `created_at` fallback.
 */
function monthKeyOfReturn(ret: SalesReturn): string {
  const raw = (ret.date || '').slice(0, 10)
  let m = raw.match(/^(\d{4})-(\d{1,2})/)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`
  const created = (ret.created_at || '').slice(0, 10)
  m = created.match(/^(\d{4})-(\d{1,2})/)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`
  return 'unknown'
}

/**
 * Format a total piece count as "N OuterUnit M Pcs" for packaged products,
 * or "N BaseUnit" for loose products (using 3-decimal precision for weight).
 */
function formatSoldQty(totalPcs: number, product: Product): string {
  const isLoose = Boolean(product.is_loose)
  if (isLoose) {
    return `${formatNumber(totalPcs, 3)} ${product.base_unit}`
  }
  const cf = Number(product.conversion_factor) || 1
  const safeCf = cf > 0 ? cf : 1
  const outer = Math.floor(totalPcs / safeCf)
  const pcs = totalPcs - outer * safeCf
  const parts: string[] = []
  if (outer > 0) parts.push(`${formatNumber(outer, 0)} ${product.outer_unit}`)
  if (pcs > 0 || outer === 0) parts.push(`${formatNumber(pcs, 0)} ${product.base_unit}`)
  return parts.join(' ')
}

// ----------------------------------------------------------------------------
// Component
// ----------------------------------------------------------------------------

export function ProductWiseSales() {
  const sales = useSales() // non-deleted only (SaleService.all filters)
  const allSaleItems = useAllSaleItems() // non-deleted only (fixed)
  const products = useProducts() // non-deleted only (ProductService.all filters)
  const salesReturns = useSalesReturns() // all returns (SalesReturn has no is_deleted)

  // Default to the current month.
  const [monthFilter, setMonthFilter] = useState<string>(currentMonthKey())
  const [companyFilter, setCompanyFilter] = useState<string>('all')
  const [productSearch, setProductSearch] = useState('')
  const [expanded, setExpanded] = useState<Set<number>>(new Set())

  // ---- Build saleId → Sale lookup ----
  const saleMap = useMemo(() => {
    const m = new Map<number, Sale>()
    for (const s of sales ?? []) {
      if (s.id != null) m.set(s.id, s)
    }
    return m
  }, [sales])

  // ---- Build productId → Product lookup ----
  const productMap = useMemo(() => {
    const m = new Map<number, Product>()
    for (const p of products ?? []) {
      if (p.id != null) m.set(p.id, p)
    }
    return m
  }, [products])

  // ---- Available months (newest first) — includes months from both sales
  // and sales_returns so a month with only returns still appears.
  const months = useMemo(() => {
    const set = new Set<string>()
    for (const s of sales ?? []) {
      set.add(monthKeyOf(s))
    }
    for (const r of salesReturns ?? []) {
      set.add(monthKeyOfReturn(r))
    }
    return Array.from(set).sort((a, b) => {
      if (a === 'unknown') return 1
      if (b === 'unknown') return -1
      return b.localeCompare(a)
    })
  }, [sales, salesReturns])

  // ---- Auto-populated Company / Brand dropdown options ----
  // Normalized with trim() so trailing spaces don't create duplicate entries.
  const companies = useMemo(() => {
    const set = new Set<string>()
    for (const p of products ?? []) {
      const name = (p.company_name ?? '').trim()
      if (name) set.add(name)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [products])

  // ---- Filter sale_items by month (via parent sale) ----
  const monthFilteredItems = useMemo<SaleItem[]>(() => {
    const items = allSaleItems ?? []
    if (monthFilter === 'all') return items
    return items.filter((si) => {
      const sale = saleMap.get(si.sale_id)
      if (!sale) return false
      return monthKeyOf(sale) === monthFilter
    })
  }, [allSaleItems, saleMap, monthFilter])

  // ---- Filter sales_returns by month ----
  const monthFilteredReturns = useMemo<SalesReturn[]>(() => {
    const returns = salesReturns ?? []
    // SalesReturn has no is_deleted field — all rows are active. Guard
    // defensively with a cast so a future schema change doesn't leak.
    const active = returns.filter((r) => (r as any).is_deleted !== true)
    if (monthFilter === 'all') return active
    return active.filter((r) => monthKeyOfReturn(r) === monthFilter)
  }, [salesReturns, monthFilter])

  // ---- Aggregate per product ----
  //
  // Vyapar/Zoho-grade: deducts sales_returns so Net Sold = Gross − Returns.
  //
  // Pass 1: per-(product, sale) accumulator for gross sale_items (unchanged
  // from the previous fix — sums qty/total/profit per invoice+product so the
  // parent row totals always match the expanded invoice rows).
  //
  // Pass 2: per-(product) returns accumulator — sums total_pcs / total_amount
  // from sales_returns. Profit on returns is treated as a reversal of the
  // original gross profit at the product's current margin (we don't have a
  // per-return profit field, so we deduct the returned value's proportional
  // profit using the product's gross margin). This keeps Net Profit
  // conservative and tied to the product's actual profitability.
  //
  // Pass 3: build ProductAgg[] — derive ALL parent-row totals DIRECTLY from
  // the `invoices` + `returns` arrays so they always 100% match the expanded
  // breakdown.
  const productAggs = useMemo<ProductAgg[]>(() => {
    // ---- Pass 1: per-(product, sale) accumulator for gross sale_items ----
    const byProductThenSale = new Map<
      number,
      Map<number, { sale: Sale; qty: number; total: number; profit: number; rate: number }>
    >()
    // Track which products pass the company + search filter so we can apply
    // the same filter to returns.
    const productPassesFilter = new Map<number, boolean>()
    for (const si of monthFilteredItems) {
      // Skip ad-hoc / unlisted items (no product_id) — they have no Product
      // Master row so they cannot be aggregated by product. They're already
      // captured in the invoice totals; just excluded from this per-product
      // breakdown view.
      if (si.product_id == null) continue
      const product = productMap.get(si.product_id)
      if (!product) continue
      // Company filter (normalized trim+toLowerCase comparison)
      if (companyFilter !== 'all') {
        const rowCompany = (product.company_name ?? '').trim().toLowerCase()
        if (rowCompany !== companyFilter.trim().toLowerCase()) continue
      }
      // Product search (Name or SKU, case-insensitive)
      const q = productSearch.trim().toLowerCase()
      if (q) {
        const name = product.name.toLowerCase()
        const sku = product.sku.toLowerCase()
        if (!name.includes(q) && !sku.includes(q)) continue
      }
      productPassesFilter.set(si.product_id, true)
      const sale = saleMap.get(si.sale_id)
      if (!sale) continue

      const pid = si.product_id
      let bySale = byProductThenSale.get(pid)
      if (!bySale) {
        bySale = new Map()
        byProductThenSale.set(pid, bySale)
      }
      let acc = bySale.get(si.sale_id)
      if (!acc) {
        acc = { sale, qty: 0, total: 0, profit: 0, rate: si.rate }
        bySale.set(si.sale_id, acc)
      }
      acc.qty += si.quantity_pcs || 0
      acc.total += si.total || 0
      acc.profit += si.item_profit || 0
    }

    // ---- Pass 2: per-product returns accumulator ----
    // Map<productId, { qty, total, returns: ReturnLine[] }>
    const returnsByProduct = new Map<
      number,
      { qty: number; total: number; returns: ReturnLine[] }
    >()
    for (const ret of monthFilteredReturns) {
      const product = productMap.get(ret.product_id)
      if (!product) continue
      // Apply the SAME company + search filter as sale_items
      if (companyFilter !== 'all') {
        const rowCompany = (product.company_name ?? '').trim().toLowerCase()
        if (rowCompany !== companyFilter.trim().toLowerCase()) continue
      }
      const q = productSearch.trim().toLowerCase()
      if (q) {
        const name = product.name.toLowerCase()
        const sku = product.sku.toLowerCase()
        if (!name.includes(q) && !sku.includes(q)) continue
      }
      productPassesFilter.set(ret.product_id, true)
      let acc = returnsByProduct.get(ret.product_id)
      if (!acc) {
        acc = { qty: 0, total: 0, returns: [] }
        returnsByProduct.set(ret.product_id, acc)
      }
      acc.qty += ret.total_pcs || 0
      acc.total += ret.total_amount || 0
      acc.returns.push({
        return_no: ret.return_no,
        date: ret.date,
        customer_name: ret.customer_name,
        quantity_pcs: ret.total_pcs,
        total: ret.total_amount,
        return_id: ret.id!,
        reason: ret.reason,
      })
    }

    // ---- Pass 3: build ProductAgg[] ----
    const result: ProductAgg[] = []
    // Union of product ids from both maps (so products with only returns
    // still appear)
    const allPids = new Set<number>([
      ...byProductThenSale.keys(),
      ...returnsByProduct.keys(),
    ])
    for (const pid of allPids) {
      // Skip products that didn't pass the filter on either side
      if (!productPassesFilter.get(pid)) continue
      const product = productMap.get(pid)
      if (!product) continue

      // Build invoices array
      const invoices: InvoiceLine[] = []
      const bySale = byProductThenSale.get(pid)
      if (bySale) {
        for (const [, acc] of bySale.entries()) {
          invoices.push({
            invoice_no: acc.sale.invoice_no,
            date: acc.sale.date,
            customer_name: acc.sale.customer_name,
            quantity_pcs: acc.qty,
            rate: acc.rate,
            total: acc.total,
            item_profit: acc.profit,
            sale_id: acc.sale.id!,
          })
        }
      }
      invoices.sort((a, b) => {
        const da = (a.date || '').slice(0, 10)
        const db = (b.date || '').slice(0, 10)
        if (da !== db) return da.localeCompare(db)
        return (a.invoice_no || '').localeCompare(b.invoice_no || '')
      })

      // Build returns array
      const returns: ReturnLine[] = []
      let returnPcs = 0
      let returnValue = 0
      const retAcc = returnsByProduct.get(pid)
      if (retAcc) {
        returns.push(...retAcc.returns)
        returnPcs = retAcc.qty
        returnValue = retAcc.total
      }
      returns.sort((a, b) => {
        const da = (a.date || '').slice(0, 10)
        const db = (b.date || '').slice(0, 10)
        if (da !== db) return da.localeCompare(db)
        return (a.return_no || '').localeCompare(b.return_no || '')
      })

      // ---- Derive ALL parent-row totals DIRECTLY from the arrays ----
      let grossPcs = 0
      let grossValue = 0
      let grossProfit = 0
      for (const inv of invoices) {
        grossPcs += inv.quantity_pcs
        grossValue += inv.total
        grossProfit += inv.item_profit
      }
      // Net = Gross − Returns. Return profit reversal: use the product's gross
      // margin ratio (if grossValue > 0) to estimate the profit reversed by
      // the returned value; fall back to 0 if no gross sales.
      const grossMargin = grossValue > 0 ? grossProfit / grossValue : 0
      const returnProfit = returnValue * grossMargin
      const netPcs = grossPcs - returnPcs
      const netValue = grossValue - returnValue
      const netProfit = grossProfit - returnProfit

      result.push({
        product,
        grossPcs,
        grossValue,
        grossProfit,
        returnPcs,
        returnValue,
        netPcs,
        netValue,
        netProfit,
        billCount: invoices.length,
        returnCount: returns.length,
        invoices,
        returns,
      })
    }
    // Sort products by netValue desc (highest net revenue first)
    result.sort((a, b) => b.netValue - a.netValue)
    return result
  }, [monthFilteredItems, monthFilteredReturns, productMap, companyFilter, productSearch, saleMap])

  // ---- Grand totals (respect all filters) — Net figures ----
  const grandTotals = useMemo(() => {
    let grossPcs = 0
    let returnPcs = 0
    let netPcs = 0
    let grossValue = 0
    let returnValue = 0
    let netValue = 0
    let grossProfit = 0
    let netProfit = 0
    const bills = new Set<number>()
    const retIds = new Set<number>()
    for (const agg of productAggs) {
      grossPcs += agg.grossPcs
      returnPcs += agg.returnPcs
      netPcs += agg.netPcs
      grossValue += agg.grossValue
      returnValue += agg.returnValue
      netValue += agg.netValue
      grossProfit += agg.grossProfit
      netProfit += agg.netProfit
      for (const inv of agg.invoices) bills.add(inv.sale_id)
      for (const ret of agg.returns) retIds.add(ret.return_id)
    }
    return {
      grossPcs,
      returnPcs,
      netPcs,
      grossValue,
      returnValue,
      netValue,
      grossProfit,
      netProfit,
      billCount: bills.size,
      returnCount: retIds.size,
    }
  }, [productAggs])

  // ---- Expand / collapse toggle ----
  const toggleProduct = (pid: number) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(pid)) next.delete(pid)
      else next.add(pid)
      return next
    })
  }

  // ---- CSV Export ----
  const exportCsv = () => {
    const rows: (string | number)[][] = [
      [
        'Product Name',
        'SKU',
        'Company',
        'Type',
        'Gross Sold Qty (Outer + Pcs)',
        'Gross Sold (Pcs)',
        'Sales Return (Pcs)',
        'Net Sold Qty (Outer + Pcs)',
        'Net Sold (Pcs)',
        'Bill Count',
        'Return Count',
        'Gross Sales Value',
        'Return Value',
        'Net Sales Value',
        'Gross Profit',
        'Net Profit',
      ],
      ...productAggs.map((agg) => [
        agg.product.name,
        agg.product.sku,
        agg.product.company_name,
        agg.product.is_loose ? 'Loose' : 'Packaged',
        formatSoldQty(agg.grossPcs, agg.product),
        formatNumber(agg.grossPcs, agg.product.is_loose ? 3 : 0),
        formatNumber(agg.returnPcs, agg.product.is_loose ? 3 : 0),
        formatSoldQty(agg.netPcs, agg.product),
        formatNumber(agg.netPcs, agg.product.is_loose ? 3 : 0),
        agg.billCount,
        agg.returnCount,
        agg.grossValue.toFixed(2),
        agg.returnValue.toFixed(2),
        agg.netValue.toFixed(2),
        agg.grossProfit.toFixed(2),
        agg.netProfit.toFixed(2),
      ]),
      [
        'TOTAL',
        '',
        '',
        '',
        '',
        formatNumber(grandTotals.grossPcs, 0),
        formatNumber(grandTotals.returnPcs, 0),
        '',
        formatNumber(grandTotals.netPcs, 0),
        grandTotals.billCount,
        grandTotals.returnCount,
        grandTotals.grossValue.toFixed(2),
        grandTotals.returnValue.toFixed(2),
        grandTotals.netValue.toFixed(2),
        grandTotals.grossProfit.toFixed(2),
        grandTotals.netProfit.toFixed(2),
      ],
    ]
    const monthSuffix =
      monthFilter === 'all' ? 'all-months' : monthFilter
    downloadCSV(`product-wise-sales-${monthSuffix}`, rows)
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Product-Wise Sales Summary"
        description="Gross sold, sales returns & net sold Qty (Outer + Pcs), net sales value & profit per product — read-only view for the selected month."
      />

      {/* ---- Toolbar: month + company + product search + export ---- */}
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 pt-4">
          <div className="w-44">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue placeholder="All Months" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Months</SelectItem>
                {months.map((m) => (
                  <SelectItem key={m} value={m}>
                    {monthLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="w-44">
            <Select value={companyFilter} onValueChange={setCompanyFilter}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue placeholder="All Companies" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Companies</SelectItem>
                {companies.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              placeholder="Search product by name or SKU..."
              className="h-9 pl-9 text-xs"
            />
          </div>
          <div className="ml-auto flex items-center gap-2">
            <div className="hidden rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs lg:block">
              <span className="text-muted-foreground">Products:</span>{' '}
              <strong>{productAggs.length}</strong>
              <span className="ml-3 text-muted-foreground">Bills:</span>{' '}
              <strong>{grandTotals.billCount}</strong>
              <span className="ml-3 text-muted-foreground">Returns:</span>{' '}
              <strong className="text-red-600">{grandTotals.returnCount}</strong>
              <span className="ml-3 text-muted-foreground">Net Value:</span>{' '}
              <strong className="text-emerald-600">
                {formatINR(grandTotals.netValue)}
              </strong>
              <span className="ml-3 text-muted-foreground">Net Profit:</span>{' '}
              <strong className="text-blue-600">
                {formatINR(grandTotals.netProfit)}
              </strong>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-9 text-xs"
              onClick={exportCsv}
              disabled={productAggs.length === 0}
              title="Download product-wise sales CSV for the current filters"
            >
              <Download className="mr-1 h-3.5 w-3.5" />
              Export CSV
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* ---- Product table ---- */}
      {productAggs.length === 0 ? (
        <EmptyState
          title={(sales ?? []).length === 0 && (salesReturns ?? []).length === 0 ? 'No sales yet' : 'No matches'}
          description={
            (sales ?? []).length === 0 && (salesReturns ?? []).length === 0
              ? 'Create your first bill in Sales Bill (POS) to see product-wise sales here.'
              : 'No products match the current month / company / search filters.'
          }
          icon={<PackageSearch className="h-6 w-6" />}
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs">SKU</TableHead>
                    <TableHead className="text-xs">Company</TableHead>
                    <TableHead className="text-right text-xs">
                      Gross Sold Qty
                    </TableHead>
                    <TableHead className="text-right text-xs">
                      Return Qty
                    </TableHead>
                    <TableHead className="text-right text-xs">
                      Net Sold Qty
                    </TableHead>
                    <TableHead className="text-right text-xs">
                      Net Pcs
                    </TableHead>
                    <TableHead className="text-right text-xs">Bills</TableHead>
                    <TableHead className="text-right text-xs">
                      Net Sales Value
                    </TableHead>
                    <TableHead className="text-right text-xs">
                      Net Profit
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {productAggs.map((agg) => {
                    const pid = agg.product.id!
                    const isOpen = expanded.has(pid)
                    return (
                      <Fragment key={pid}>
                        <TableRow
                          className="cursor-pointer hover:bg-muted/40"
                          onClick={() => toggleProduct(pid)}
                        >
                          <TableCell className="p-2 text-center">
                            {isOpen ? (
                              <ChevronDown className="h-4 w-4 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-4 w-4 text-muted-foreground" />
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="text-sm font-medium">
                              {agg.product.name}
                            </div>
                            {agg.product.is_loose && (
                              <span className="inline-flex rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                                Loose
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            {agg.product.sku}
                          </TableCell>
                          <TableCell className="text-xs">
                            {agg.product.company_name}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {formatSoldQty(agg.grossPcs, agg.product)}
                          </TableCell>
                          <TableCell className="text-right text-xs text-red-600">
                            {agg.returnPcs > 0
                              ? `−${formatSoldQty(agg.returnPcs, agg.product)}`
                              : '—'}
                          </TableCell>
                          <TableCell className="text-right text-xs font-semibold">
                            {formatSoldQty(agg.netPcs, agg.product)}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {formatNumber(
                              agg.netPcs,
                              agg.product.is_loose ? 3 : 0
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {agg.billCount}
                            {agg.returnCount > 0 && (
                              <span className="ml-1 text-red-600">
                                ({agg.returnCount} ret)
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs font-semibold text-emerald-600">
                            {formatINR(agg.netValue)}
                          </TableCell>
                          <TableCell className="text-right text-xs font-semibold text-blue-600">
                            {formatINR(agg.netProfit)}
                          </TableCell>
                        </TableRow>
                        {isOpen && (
                          <TableRow className="bg-muted/20">
                            <TableCell />
                            <TableCell colSpan={10} className="p-0">
                              <div className="scrollbar-thin max-h-80 overflow-x-auto overflow-y-auto">
                                {/* ---- Invoices (Gross) section ---- */}
                                {agg.invoices.length > 0 && (
                                  <>
                                    <div className="border-b border-border bg-emerald-50/50 px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                                      Gross Sales — {agg.invoices.length} invoice{agg.invoices.length !== 1 ? 's' : ''}
                                    </div>
                                    <Table>
                                      <TableHeader className="sticky top-0 bg-card">
                                        <TableRow>
                                          <TableHead className="whitespace-nowrap text-xs">
                                            Invoice No
                                          </TableHead>
                                          <TableHead className="whitespace-nowrap text-xs">Date</TableHead>
                                          <TableHead className="whitespace-nowrap text-xs">
                                            Customer
                                          </TableHead>
                                          <TableHead className="whitespace-nowrap text-right text-xs" style={{ minWidth: '70px' }}>
                                            Qty (Pcs)
                                          </TableHead>
                                          <TableHead className="whitespace-nowrap text-right text-xs" style={{ minWidth: '75px' }}>
                                            Rate
                                          </TableHead>
                                          <TableHead className="whitespace-nowrap text-right text-xs" style={{ minWidth: '85px' }}>
                                            Total
                                          </TableHead>
                                          <TableHead className="whitespace-nowrap text-right text-xs" style={{ minWidth: '85px' }}>
                                            Profit
                                          </TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {agg.invoices.map((inv) => (
                                          <TableRow key={inv.sale_id}>
                                            <TableCell className="font-mono text-xs font-semibold">
                                              <Receipt className="mr-1 inline h-3 w-3 text-muted-foreground" />
                                              {inv.invoice_no}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {formatDate(inv.date)}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {inv.customer_name}
                                            </TableCell>
                                            <TableCell className="text-right text-xs">
                                              {formatNumber(inv.quantity_pcs, agg.product.is_loose ? 3 : 0)}
                                            </TableCell>
                                            <TableCell className="text-right text-xs">
                                              {formatINR(inv.rate)}
                                            </TableCell>
                                            <TableCell className="text-right text-xs">
                                              {formatINR(inv.total)}
                                            </TableCell>
                                            <TableCell className="text-right text-xs text-blue-600">
                                              {formatINR(inv.item_profit)}
                                            </TableCell>
                                          </TableRow>
                                        ))}
                                        {/* ---- Footer Total row (Gross) ---- */}
                                        <TableRow className="border-t-2 border-border bg-muted/40 font-semibold">
                                          <TableCell className="text-xs" colSpan={3}>
                                            Gross Total
                                          </TableCell>
                                          <TableCell className="text-right text-xs">
                                            {formatNumber(agg.grossPcs, agg.product.is_loose ? 3 : 0)}
                                          </TableCell>
                                          <TableCell />
                                          <TableCell className="text-right text-xs text-emerald-700">
                                            {formatINR(agg.grossValue)}
                                          </TableCell>
                                          <TableCell className="text-right text-xs text-blue-700">
                                            {formatINR(agg.grossProfit)}
                                          </TableCell>
                                        </TableRow>
                                      </TableBody>
                                    </Table>
                                  </>
                                )}
                                {/* ---- Returns section ---- */}
                                {agg.returns.length > 0 && (
                                  <>
                                    <div className="border-b border-t border-border bg-red-50/50 px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-red-700">
                                      Sales Returns — {agg.returns.length} return{agg.returns.length !== 1 ? 's' : ''}
                                    </div>
                                    <Table>
                                      <TableHeader className="sticky top-0 bg-card">
                                        <TableRow>
                                          <TableHead className="text-xs">
                                            Return No
                                          </TableHead>
                                          <TableHead className="text-xs">Date</TableHead>
                                          <TableHead className="text-xs">
                                            Customer
                                          </TableHead>
                                          <TableHead className="text-right text-xs">
                                            Qty (Pcs)
                                          </TableHead>
                                          <TableHead className="text-xs">
                                            Reason
                                          </TableHead>
                                          <TableHead className="text-right text-xs">
                                            Return Value
                                          </TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {agg.returns.map((ret) => (
                                          <TableRow key={ret.return_id}>
                                            <TableCell className="font-mono text-xs font-semibold text-red-700">
                                              <Undo2 className="mr-1 inline h-3 w-3 text-red-500" />
                                              {ret.return_no}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {formatDate(ret.date)}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {ret.customer_name}
                                            </TableCell>
                                            <TableCell className="text-right text-xs text-red-600">
                                              −{formatNumber(ret.quantity_pcs, agg.product.is_loose ? 3 : 0)}
                                            </TableCell>
                                            <TableCell className="text-xs text-muted-foreground">
                                              {ret.reason || '—'}
                                            </TableCell>
                                            <TableCell className="text-right text-xs text-red-600">
                                              −{formatINR(ret.total)}
                                            </TableCell>
                                          </TableRow>
                                        ))}
                                        {/* ---- Footer Total row (Returns) ---- */}
                                        <TableRow className="border-t-2 border-border bg-red-50/40 font-semibold">
                                          <TableCell className="text-xs text-red-700" colSpan={3}>
                                            Returns Total
                                          </TableCell>
                                          <TableCell className="text-right text-xs text-red-700">
                                            −{formatNumber(agg.returnPcs, agg.product.is_loose ? 3 : 0)}
                                          </TableCell>
                                          <TableCell />
                                          <TableCell className="text-right text-xs text-red-700">
                                            −{formatINR(agg.returnValue)}
                                          </TableCell>
                                        </TableRow>
                                      </TableBody>
                                    </Table>
                                  </>
                                )}
                                {/* ---- Net summary footer ---- */}
                                <div className="flex flex-wrap items-center justify-between gap-2 border-t-2 border-border bg-muted/50 px-3 py-2 text-xs font-semibold">
                                  <span>Net Sold (after returns):</span>
                                  <div className="flex flex-wrap gap-3">
                                    <span>
                                      Qty:{' '}
                                      {formatSoldQty(agg.netPcs, agg.product)}
                                    </span>
                                    <span className="text-emerald-700">
                                      Net Value: {formatINR(agg.netValue)}
                                    </span>
                                    <span className="text-blue-700">
                                      Net Profit: {formatINR(agg.netProfit)}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
