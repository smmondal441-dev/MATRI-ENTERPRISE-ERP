'use client'

// Modal state-reset-on-open pattern triggers react-hooks/set-state-in-effect;
// the resets are intentional (each modal open should start with fresh filters).
/* eslint-disable react-hooks/set-state-in-effect */

// ============================================================================
// GodownPickList — Daily Godown Pick List / Item-Wise Load Sheet
// ----------------------------------------------------------------------------
// Consolidates all sale_items across a chosen date / route / company / invoice
// selection into a single item-wise pick table grouped by Company / Brand, with
// auto-calculated Full Peti / Bag and Loose Pcs columns, brand-level subtotals,
// grand totals, included-bills footer, A4 print layout, and CSV export.
//
// Pure computation over existing sales + sale_items + products + customers +
// distributorSettings. NO schema changes, NO new DB columns.
//
// Mounted as a modal from SalesLedger.tsx ("Godown Pick List" button) and from
// the top header quick-action bar in page.tsx.
// ============================================================================

import { useState, useMemo, useEffect } from 'react'
import {
  useSales,
  useCustomers,
  useAllSaleItems,
  useProducts,
  useSettings,
} from '@/lib/hooks/use-erp'
import { SaleService } from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  formatDate,
  todayISO,
  downloadCSV,
} from '@/lib/utils/format'
import { printInvoiceInIframe } from '@/lib/print/printUtils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useToast } from '@/hooks/use-toast'
import {
  X,
  Printer,
  Download,
  ClipboardList,
} from 'lucide-react'
import type { Sale, SaleItem, Product, Customer } from '@/lib/db/dexie'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface PickRow {
  brand: string
  productName: string
  productSku: string
  packing: string
  pcsPerPeti: number
  totalPcs: number
  fullPeti: number
  loosePcs: number
  billsCount: number
  totalAmount: number
}

interface BrandGroup {
  brand: string
  rows: PickRow[]
  subtotalPeti: number
  subtotalLoose: number
  subtotalPcs: number
  subtotalAmount: number
}

interface GrandTotals {
  billsCount: number
  totalPeti: number
  totalLoose: number
  totalPcs: number
  totalAmount: number
}

interface GodownPickListProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  // Optional initial date — when SalesLedger opens the modal it passes the
  // active DSR date so the operator doesn't have to re-pick it.
  initialDate?: string
  // Optional initial route filter.
  initialRoute?: string
}

export function GodownPickList({
  open,
  onOpenChange,
  initialDate,
  initialRoute,
}: GodownPickListProps) {
  const sales = useSales()
  const customers = useCustomers()
  const allSaleItems = useAllSaleItems()
  const products = useProducts()
  const settings = useSettings()
  const { toast } = useToast()

  // ---- Filters ----
  const [dateFrom, setDateFrom] = useState<string>(initialDate || todayISO())
  const [dateTo, setDateTo] = useState<string>(initialDate || todayISO())
  const [routeFilter, setRouteFilter] = useState<string>(initialRoute || 'all')
  const [companyFilter, setCompanyFilter] = useState<string>('all')
  // Invoice selector toggle: when true (default) all matching bills are
  // included; the operator can uncheck specific invoices in the footer list.
  const [excludedSaleIds, setExcludedSaleIds] = useState<Set<string>>(new Set())

  // Re-sync filters when the modal re-opens with new initial values.
  useEffect(() => {
    if (open) {
      setDateFrom(initialDate || todayISO())
      setDateTo(initialDate || todayISO())
      setRouteFilter(initialRoute || 'all')
      setCompanyFilter('all')
      setExcludedSaleIds(new Set())
    }
  }, [open, initialDate, initialRoute])

  // ---- Build product lookup ----
  const productMap = useMemo(() => {
    const m = new Map<string, Product>()
    for (const p of products ?? []) {
      if (p.id != null) m.set(String(p.id), p)
    }
    return m
  }, [products])

  // ---- Build customer lookup ----
  const customerMap = useMemo(() => {
    const m = new Map<string, Customer>()
    for (const c of customers ?? []) {
      if (c.id != null) m.set(String(c.id), c)
    }
    return m
  }, [customers])

  // ---- Build saleId → sale lookup (for sale_items joins) ----
  const saleMap = useMemo(() => {
    const m = new Map<string, Sale>()
    for (const s of sales ?? []) {
      if (s.id != null) m.set(String(s.id), s)
    }
    return m
  }, [sales])

  // ---- Apply date + route + company filters to sales ----
  // Company filter is matched via sale_items → product → company_name (same
  // logic as SalesLedger's companyFilter).
  const filteredSales = useMemo(() => {
    if (!sales) return []
    return sales.filter((s) => {
      if (s.is_deleted) return false
      const d = (s.date || '').slice(0, 10)
      if (dateFrom && d < dateFrom) return false
      if (dateTo && d > dateTo) return false
      // Route filter — match against the sale's customer's route_area (or
      // the legacy `route` field). Walk-in customers have route_area =
      // 'Walk-in' so they always sort into their own bucket.
      if (routeFilter !== 'all') {
        const cust = customerMap.get(String(s.customer_id))
        const route = (cust?.route_area ?? cust?.route ?? '').trim().toLowerCase()
        if (route !== routeFilter.trim().toLowerCase()) return false
      }
      // Company filter — resolved via sale_items → product.company_name.
      if (companyFilter !== 'all') {
        const items = (allSaleItems ?? []).filter(
          (si) => String(si.sale_id) === String(s.id)
        )
        const matches = items.some((si) => {
          if (si.product_id == null) return false
          const prod = productMap.get(String(si.product_id))
          return (prod?.company_name ?? '').trim().toLowerCase() ===
            companyFilter.trim().toLowerCase()
        })
        if (!matches) return false
      }
      return true
    })
  }, [sales, dateFrom, dateTo, routeFilter, companyFilter, customerMap, allSaleItems, productMap])

  // ---- Distinct routes for the dropdown ----
  const routeOptions = useMemo(() => {
    const set = new Set<string>()
    for (const c of customers ?? []) {
      const r = (c.route_area ?? c.route ?? '').trim()
      if (r) set.add(r)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [customers])

  // ---- Distinct companies for the dropdown ----
  const companyOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of products ?? []) {
      const c = (p.company_name ?? '').trim()
      if (c) set.add(c)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [products])

  // ---- Aggregate sale_items for the INCLUDED invoices ----
  // An invoice is "included" when its id is NOT in excludedSaleIds.
  const { brandGroups, grandTotals, includedSales } = useMemo(() => {
    const included = filteredSales.filter(
      (s) => s.id != null && !excludedSaleIds.has(String(s.id))
    )
    const includedIds = new Set(included.map((s) => String(s.id)))

    // Per-(productKey) accumulator
    const byProduct = new Map<
      string,
      {
        brand: string
        productName: string
        productSku: string
        packing: string
        pcsPerPeti: number
        totalPcs: number
        billsCount: Set<string>
        totalAmount: number
      }
    >()

    for (const si of allSaleItems ?? []) {
      const sid = String(si.sale_id)
      if (!includedIds.has(sid)) continue
      // Resolve product (null for custom/unlisted items)
      const prod = si.product_id != null ? productMap.get(String(si.product_id)) : undefined
      const brand = prod ? (prod.company_name ?? '').trim() || 'Unbranded / Custom' : 'Unbranded / Custom'
      // Use product_id as the key when available; otherwise fall back to a
      // composite of product_name + rate so two custom items with the same
      // name but different rates don't get merged.
      const key = si.product_id != null
        ? `pid:${si.product_id}`
        : `custom:${si.product_name}|${si.rate}`
      const productName = si.product_name || prod?.name || 'Unknown Item'
      const productSku = si.product_sku || prod?.sku || ''
      const packing = prod?.pack_size || ''
      // pcsPerPeti = the product's conversion_factor (1 Bag = N Pcs). For
      // loose products (sold by weight) conversion_factor = 1, so the Full
      // Peti column is 0 and all qty shows as Loose Pcs. For custom items
      // (no product link), default to 1 so qty shows as Loose Pcs.
      const pcsPerPeti = prod ? Number(prod.conversion_factor) || 1 : 1

      let acc = byProduct.get(key)
      if (!acc) {
        acc = {
          brand,
          productName,
          productSku,
          packing,
          pcsPerPeti,
          totalPcs: 0,
          billsCount: new Set<string>(),
          totalAmount: 0,
        }
        byProduct.set(key, acc)
      }
      acc.totalPcs += si.quantity_pcs || 0
      acc.totalAmount += si.total || 0
      acc.billsCount.add(sid)
    }

    // ---- Group rows by brand, compute peti/loose split, brand subtotals ----
    const byBrand = new Map<string, PickRow[]>()
    for (const acc of byProduct.values()) {
      const fullPeti = acc.pcsPerPeti > 1 ? Math.floor(acc.totalPcs / acc.pcsPerPeti) : 0
      const loosePcs = acc.pcsPerPeti > 1 ? acc.totalPcs % acc.pcsPerPeti : acc.totalPcs
      const row: PickRow = {
        brand: acc.brand,
        productName: acc.productName,
        productSku: acc.productSku,
        packing: acc.packing,
        pcsPerPeti: acc.pcsPerPeti,
        totalPcs: acc.totalPcs,
        fullPeti,
        loosePcs,
        billsCount: acc.billsCount.size,
        totalAmount: acc.totalAmount,
      }
      let arr = byBrand.get(acc.brand)
      if (!arr) {
        arr = []
        byBrand.set(acc.brand, arr)
      }
      arr.push(row)
    }

    // Sort brands alphabetically; rows within a brand by product name.
    const brandGroups: BrandGroup[] = Array.from(byBrand.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([brand, rows]) => {
        rows.sort((a, b) => a.productName.localeCompare(b.productName))
        const subtotalPeti = rows.reduce((s, r) => s + r.fullPeti, 0)
        const subtotalLoose = rows.reduce((s, r) => s + r.loosePcs, 0)
        const subtotalPcs = rows.reduce((s, r) => s + r.totalPcs, 0)
        const subtotalAmount = rows.reduce((s, r) => s + r.totalAmount, 0)
        return { brand, rows, subtotalPeti, subtotalLoose, subtotalPcs, subtotalAmount }
      })

    // ---- Grand totals ----
    const grandTotals: GrandTotals = {
      billsCount: included.length,
      totalPeti: brandGroups.reduce((s, g) => s + g.subtotalPeti, 0),
      totalLoose: brandGroups.reduce((s, g) => s + g.subtotalLoose, 0),
      totalPcs: brandGroups.reduce((s, g) => s + g.subtotalPcs, 0),
      totalAmount: brandGroups.reduce((s, g) => s + g.subtotalAmount, 0),
    }

    return { brandGroups, grandTotals, includedSales: included }
  }, [filteredSales, excludedSaleIds, allSaleItems, productMap])

  // ----------------------------------------------------------------------------
  // Toggle invoice inclusion
  // ----------------------------------------------------------------------------
  const toggleInvoice = (saleId: string) => {
    setExcludedSaleIds((prev) => {
      const next = new Set(prev)
      if (next.has(saleId)) next.delete(saleId)
      else next.add(saleId)
      return next
    })
  }

  // ----------------------------------------------------------------------------
  // CSV export
  // ----------------------------------------------------------------------------
  const exportCsv = () => {
    if (grandTotals.billsCount === 0) {
      toast({ title: 'Nothing to export', variant: 'destructive' })
      return
    }
    const rows: (string | number)[][] = [
      ['Godown Pick List / Load Sheet'],
      [`Date Range: ${dateFrom || 'all'} → ${dateTo || 'all'}`],
      [`Route: ${routeFilter === 'all' ? 'All Routes' : routeFilter}`],
      [`Company: ${companyFilter === 'all' ? 'All Companies' : companyFilter}`],
      [`Generated: ${todayISO()}`],
      [],
      [
        'Sl',
        'Company / Brand',
        'Product Name',
        'SKU',
        'Packing',
        'Pcs / Peti',
        'Full Peti / Bag',
        'Loose Pcs',
        'Total Pcs',
        'Bills Count',
        'Total Amount (₹)',
      ],
    ]
    let sl = 1
    for (const g of brandGroups) {
      for (const r of g.rows) {
        rows.push([
          sl++,
          g.brand,
          r.productName,
          r.productSku,
          r.packing,
          r.pcsPerPeti,
          r.fullPeti,
          r.loosePcs,
          r.totalPcs,
          r.billsCount,
          r.totalAmount.toFixed(2),
        ])
      }
      rows.push([
        '',
        `Subtotal — ${g.brand}`,
        '',
        '',
        '',
        '',
        g.subtotalPeti,
        g.subtotalLoose,
        g.subtotalPcs,
        '',
        g.subtotalAmount.toFixed(2),
      ])
    }
    rows.push([])
    rows.push([
      'GRAND TOTAL',
      '',
      '',
      '',
      '',
      '',
      grandTotals.totalPeti,
      grandTotals.totalLoose,
      grandTotals.totalPcs,
      grandTotals.billsCount,
      grandTotals.totalAmount.toFixed(2),
    ])
    rows.push([])
    rows.push(['Included Invoices:'])
    rows.push(['Invoice No', 'Date', 'Customer', 'Route', 'Total Amount'])
    for (const s of includedSales) {
      const cust = customerMap.get(String(s.customer_id))
      rows.push([
        s.invoice_no,
        s.date,
        s.customer_name,
        cust?.route_area ?? cust?.route ?? '',
        s.total_amount.toFixed(2),
      ])
    }
    downloadCSV(`Godown-Pick-List-${dateFrom || todayISO()}`, rows)
    toast({ title: 'CSV downloaded', description: `${grandTotals.billsCount} bills` })
  }

  // ----------------------------------------------------------------------------
  // Print (A4) via isolated iframe
  // ----------------------------------------------------------------------------
  const printPickList = () => {
    if (grandTotals.billsCount === 0) {
      toast({ title: 'Nothing to print', variant: 'destructive' })
      return
    }
    const html = buildPickListHtml(
      brandGroups,
      grandTotals,
      includedSales,
      customerMap,
      {
        dateFrom,
        dateTo,
        routeFilter,
        companyFilter,
        storeName: settings?.store_name || 'MATRI ENTERPRISE',
        storeAddress: settings?.address || '',
        storePhone: settings?.phone || '',
        storeGstin: settings?.gstin || '',
      }
    )
    const css = buildPickListCss()
    printInvoiceInIframe(html, css)
  }

  // ----------------------------------------------------------------------------
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[95vh] max-w-6xl w-[97vw] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ClipboardList className="h-5 w-5" />
            <span>Godown Pick List / Load Sheet</span>
            <span className="rounded bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
              {grandTotals.billsCount} bills · {formatNumber(grandTotals.totalPcs, 0)} pcs
            </span>
          </DialogTitle>
        </DialogHeader>

        {/* ---- Filter bar ---- */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5 rounded-md border border-border bg-muted/30 p-3">
          <div>
            <Label className="mb-1 block text-xs font-medium">From Date</Label>
            <Input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div>
            <Label className="mb-1 block text-xs font-medium">To Date</Label>
            <Input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div>
            <Label className="mb-1 block text-xs font-medium">Route / Area</Label>
            <Select value={routeFilter} onValueChange={setRouteFilter}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Routes</SelectItem>
                {routeOptions.map((r) => (
                  <SelectItem key={r} value={r}>{r}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="mb-1 block text-xs font-medium">Company / Brand</Label>
            <Select value={companyFilter} onValueChange={setCompanyFilter}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Companies</SelectItem>
                {companyOptions.map((c) => (
                  <SelectItem key={c} value={c}>{c}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-end gap-2">
            <Button variant="outline" size="sm" onClick={printPickList} className="h-9">
              <Printer className="mr-1 h-3.5 w-3.5" /> Print A4
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv} className="h-9">
              <Download className="mr-1 h-3.5 w-3.5" /> CSV
            </Button>
          </div>
        </div>

        {/* ---- Consolidated pick table (grouped by brand) ---- */}
        {brandGroups.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            <ClipboardList className="mx-auto mb-2 h-8 w-8 opacity-40" />
            No bills match the selected filters. Adjust the date / route / company
            above and try again.
          </div>
        ) : (
          <div className="scrollbar-thin max-h-[55vh] overflow-auto rounded-md border border-border">
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-card">
                <tr className="border-b border-border">
                  <th className="px-2 py-2 text-left font-semibold">[ ] Picked</th>
                  <th className="px-2 py-2 text-left font-semibold">Sl</th>
                  <th className="px-2 py-2 text-left font-semibold">Product Name</th>
                  <th className="px-2 py-2 text-left font-semibold">Packing</th>
                  <th className="px-2 py-2 text-right font-semibold">Full Peti / Bag</th>
                  <th className="px-2 py-2 text-right font-semibold">Loose Pcs</th>
                  <th className="px-2 py-2 text-right font-semibold">Total Pcs</th>
                  <th className="px-2 py-2 text-right font-semibold">Bills</th>
                  <th className="px-2 py-2 text-right font-semibold">Amount (₹)</th>
                </tr>
              </thead>
              <tbody>
                {brandGroups.map((g) => (
                  <BrandRows key={g.brand} group={g} />
                ))}
              </tbody>
              <tfoot className="sticky bottom-0 bg-muted/80 font-bold">
                <tr className="border-t-2 border-border">
                  <td colSpan={4} className="px-2 py-2 text-right">GRAND TOTAL</td>
                  <td className="px-2 py-2 text-right">{formatNumber(grandTotals.totalPeti, 0)}</td>
                  <td className="px-2 py-2 text-right">{formatNumber(grandTotals.totalLoose, 0)}</td>
                  <td className="px-2 py-2 text-right">{formatNumber(grandTotals.totalPcs, 0)}</td>
                  <td className="px-2 py-2 text-right">{grandTotals.billsCount}</td>
                  <td className="px-2 py-2 text-right">{formatINR(grandTotals.totalAmount)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {/* ---- Invoice checklist (ALL filtered sales, with include/exclude) ----
            We render the FULL filteredSales list (not just includedSales) so
            the user can re-include an invoice after unchecking it. Excluded
            invoices stay visible with a dashed border + line-through so they
            can be toggled back on. The `includedSales` array (used for the
            pick-list table + grand totals) is derived separately from the
            excludedSaleIds set. */}
        {filteredSales.length > 0 && (
          <div className="rounded-md border border-border bg-muted/20 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Invoices ({includedSales.length} included · {filteredSales.length - includedSales.length} excluded · click to toggle)
              </h4>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">
                  Total Dispatch Value: <strong className="text-foreground">{formatINR(grandTotals.totalAmount)}</strong>
                </span>
                {/* Select All: clear the excluded set so every invoice is included */}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setExcludedSaleIds(new Set())}
                  disabled={excludedSaleIds.size === 0}
                  title="Include all filtered invoices"
                >
                  Select All
                </Button>
                {/* Reset: exclude every filtered invoice (quick way to start
                    from scratch and only check the ones you want) */}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => {
                    setExcludedSaleIds(new Set(filteredSales.map((s) => String(s.id))))
                  }}
                  disabled={excludedSaleIds.size === filteredSales.length}
                  title="Exclude all filtered invoices"
                >
                  Reset
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-3">
              {filteredSales.map((s) => {
                const cust = customerMap.get(String(s.customer_id))
                const isExcluded = excludedSaleIds.has(String(s.id))
                return (
                  <label
                    key={s.id}
                    className={`flex cursor-pointer items-center gap-2 rounded border px-2 py-1 text-xs transition-colors ${
                      isExcluded
                        ? 'border-dashed border-border bg-muted/30 opacity-60'
                        : 'border-border bg-card hover:bg-muted/40'
                    }`}
                  >
                    <Checkbox
                      checked={!isExcluded}
                      onCheckedChange={() => toggleInvoice(String(s.id))}
                    />
                    <span className={`font-mono font-medium ${isExcluded ? 'line-through text-muted-foreground' : ''}`}>
                      {s.invoice_no}
                    </span>
                    <span className={`truncate ${isExcluded ? 'text-muted-foreground' : 'text-muted-foreground'}`}>
                      {s.customer_name}
                    </span>
                    <span className="ml-auto shrink-0 font-semibold">{formatINR(s.total_amount)}</span>
                  </label>
                )
              })}
            </div>
          </div>
        )}

        {/* ---- Footer actions ---- */}
        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <X className="mr-1 h-3.5 w-3.5" /> Close
          </Button>
          <Button onClick={printPickList} disabled={grandTotals.billsCount === 0}>
            <Printer className="mr-1 h-3.5 w-3.5" /> Print Godown Pick List (A4)
          </Button>
          <Button variant="outline" onClick={exportCsv} disabled={grandTotals.billsCount === 0}>
            <Download className="mr-1 h-3.5 w-3.5" /> Download CSV
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ----------------------------------------------------------------------------
// BrandRows — renders a brand header + its product rows + a brand subtotal
// ----------------------------------------------------------------------------

function BrandRows({ group }: { group: BrandGroup }) {
  return (
    <>
      <tr className="border-b border-border bg-muted/40">
        <td colSpan={9} className="px-2 py-1.5 text-xs font-bold uppercase tracking-wide">
          {group.brand}
          <span className="ml-2 font-normal text-muted-foreground">
            ({group.rows.length} SKU{group.rows.length === 1 ? '' : 's'})
          </span>
        </td>
      </tr>
      {group.rows.map((r, i) => (
        <tr key={`${group.brand}-${i}`} className="border-b border-border/50 hover:bg-muted/20">
          <td className="px-2 py-1.5 text-center">
            <span className="inline-block h-3.5 w-3.5 rounded border border-border" />
          </td>
          <td className="px-2 py-1.5 text-muted-foreground">{i + 1}</td>
          <td className="px-2 py-1.5">
            <div className="font-medium">{r.productName}</div>
            {r.productSku && (
              <div className="font-mono text-[10px] text-muted-foreground">{r.productSku}</div>
            )}
          </td>
          <td className="px-2 py-1.5 text-muted-foreground">
            {r.packing || '—'}
            {r.pcsPerPeti > 1 && (
              <span className="ml-1 text-[10px]">(1 = {r.pcsPerPeti} pcs)</span>
            )}
          </td>
          <td className="px-2 py-1.5 text-right font-semibold">{formatNumber(r.fullPeti, 0)}</td>
          <td className="px-2 py-1.5 text-right">{formatNumber(r.loosePcs, 0)}</td>
          <td className="px-2 py-1.5 text-right font-semibold">{formatNumber(r.totalPcs, 0)}</td>
          <td className="px-2 py-1.5 text-right text-muted-foreground">{r.billsCount}</td>
          <td className="px-2 py-1.5 text-right">{formatINR(r.totalAmount)}</td>
        </tr>
      ))}
      {/* Brand subtotal */}
      <tr className="border-b border-border bg-muted/30 font-semibold">
        <td colSpan={4} className="px-2 py-1.5 text-right text-[11px] uppercase">
          Subtotal — {group.brand}
        </td>
        <td className="px-2 py-1.5 text-right">{formatNumber(group.subtotalPeti, 0)}</td>
        <td className="px-2 py-1.5 text-right">{formatNumber(group.subtotalLoose, 0)}</td>
        <td className="px-2 py-1.5 text-right">{formatNumber(group.subtotalPcs, 0)}</td>
        <td className="px-2 py-1.5"></td>
        <td className="px-2 py-1.5 text-right">{formatINR(group.subtotalAmount)}</td>
      </tr>
    </>
  )
}

// ----------------------------------------------------------------------------
// Print HTML + CSS builders for the A4 Godown Pick List
// ----------------------------------------------------------------------------

interface PrintContext {
  dateFrom: string
  dateTo: string
  routeFilter: string
  companyFilter: string
  storeName: string
  storeAddress: string
  storePhone: string
  storeGstin: string
}

function buildPickListHtml(
  brandGroups: BrandGroup[],
  grand: GrandTotals,
  includedSales: Sale[],
  customerMap: Map<string, Customer>,
  ctx: PrintContext
): string {
  const dateLabel =
    ctx.dateFrom || ctx.dateTo
      ? `${ctx.dateFrom || 'start'} → ${ctx.dateTo || 'today'}`
      : 'All Dates'
  const routeLabel = ctx.routeFilter === 'all' ? 'All Routes' : ctx.routeFilter
  const companyLabel = ctx.companyFilter === 'all' ? 'All Companies' : ctx.companyFilter

  const brandBlocks = brandGroups
    .map((g) => {
      const rows = g.rows
        .map(
          (r, i) => `
        <tr>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">
            <span style="display:inline-block; width:10px; height:10px; border:1.5px solid #000;"></span>
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">${i + 1}</td>
          <td style="padding:3px 5px; border:1px solid #000;">
            <strong>${escapeHtml(r.productName)}</strong>
            ${r.productSku ? `<div style="font-size:8px; color:#555;">${escapeHtml(r.productSku)}</div>` : ''}
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">
            ${escapeHtml(r.packing || '—')}
            ${r.pcsPerPeti > 1 ? `<div style="font-size:8px;">1 = ${r.pcsPerPeti} pcs</div>` : ''}
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:700; font-size:13px;">${formatNumber(r.fullPeti, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:600;">${formatNumber(r.loosePcs, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:700;">${formatNumber(r.totalPcs, 0)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${r.billsCount}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatINR(r.totalAmount)}</td>
        </tr>`
        )
        .join('')
      return `
      <tr style="background:#e5e7eb;">
        <td colspan="9" style="padding:4px 6px; border:1px solid #000; font-weight:700; text-transform:uppercase; font-size:11px;">
          ${escapeHtml(g.brand)} <span style="font-weight:400; color:#555;">(${g.rows.length} SKU${g.rows.length === 1 ? '' : 's'})</span>
        </td>
      </tr>
      ${rows}
      <tr style="background:#f3f4f6; font-weight:600;">
        <td colspan="4" style="padding:3px 5px; border:1px solid #000; text-align:right; font-size:10px; text-transform:uppercase;">Subtotal — ${escapeHtml(g.brand)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(g.subtotalPeti, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(g.subtotalLoose, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatNumber(g.subtotalPcs, 0)}</td>
        <td style="padding:3px 5px; border:1px solid #000;"></td>
        <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatINR(g.subtotalAmount)}</td>
      </tr>`
    })
    .join('')

  const includedRows = includedSales
    .map(
      (s) => {
        const c = customerMap.get(String(s.customer_id))
        return `
      <tr>
        <td style="padding:2px 5px; border:1px solid #000; font-family:monospace;">${escapeHtml(s.invoice_no)}</td>
        <td style="padding:2px 5px; border:1px solid #000;">${escapeHtml(s.date)}</td>
        <td style="padding:2px 5px; border:1px solid #000;">${escapeHtml(s.customer_name)}</td>
        <td style="padding:2px 5px; border:1px solid #000;">${escapeHtml(c?.route_area ?? c?.route ?? '')}</td>
        <td style="padding:2px 5px; border:1px solid #000; text-align:right;">${formatINR(s.total_amount)}</td>
      </tr>`
      }
    )
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Godown Pick List — ${escapeHtml(dateLabel)}</title>
</head>
<body style="font-family: 'Noto Sans', 'Helvetica', sans-serif; color:#000; margin:0; padding:8mm;">
  <div style="text-align:center; margin-bottom:6px;">
    <div style="font-size:9px; font-weight:700; letter-spacing:1px;">GODOWN PICK LIST / LOAD SHEET</div>
    <div style="font-size:20px; font-weight:800; letter-spacing:1px; margin-top:2px;">${escapeHtml(ctx.storeName)}</div>
    ${ctx.storeAddress ? `<div style="font-size:9px;">${escapeHtml(ctx.storeAddress)}</div>` : ''}
    <div style="font-size:9px;">
      ${ctx.storePhone ? `<strong>Phone:</strong> ${escapeHtml(ctx.storePhone)} &nbsp;·&nbsp;` : ''}
      ${ctx.storeGstin ? `<strong>GSTIN:</strong> <span style="font-family:monospace;">${escapeHtml(ctx.storeGstin)}</span>` : ''}
    </div>
  </div>

  <div style="display:flex; justify-content:space-between; font-size:10px; border:2px solid #000; padding:4px 6px; margin-bottom:6px;">
    <div><strong>Date:</strong> ${escapeHtml(dateLabel)}</div>
    <div><strong>Route:</strong> ${escapeHtml(routeLabel)}</div>
    <div><strong>Company:</strong> ${escapeHtml(companyLabel)}</div>
    <div><strong>Generated:</strong> ${todayISO()}</div>
  </div>

  <table style="width:100%; border-collapse:collapse; font-size:10px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:4px 5px; border:1px solid #000; width:24px;">[ ]</th>
        <th style="padding:4px 5px; border:1px solid #000; width:24px;">Sl</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:left;">Product Name</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:center;">Packing</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Full Peti / Bag</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Loose Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Total Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Bills</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Amount (₹)</th>
      </tr>
    </thead>
    <tbody>
      ${brandBlocks || '<tr><td colspan="9" style="padding:8px; text-align:center; border:1px solid #000;">No bills match the selected filters.</td></tr>'}
    </tbody>
    <tfoot>
      <tr style="background:#e5e7eb; font-weight:800;">
        <td colspan="4" style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:11px;">GRAND TOTAL</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:13px;">${formatNumber(grand.totalPeti, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${formatNumber(grand.totalLoose, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:13px;">${formatNumber(grand.totalPcs, 0)}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right;">${grand.billsCount}</td>
        <td style="padding:5px 6px; border:2px solid #000; text-align:right; font-size:13px;">${formatINR(grand.totalAmount)}</td>
      </tr>
    </tfoot>
  </table>

  <h3 style="font-size:11px; margin:10px 0 3px 0;">Included Invoices (${includedSales.length})</h3>
  <table style="width:100%; border-collapse:collapse; font-size:9.5px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:3px 5px; border:1px solid #000; text-align:left;">Invoice No</th>
        <th style="padding:3px 5px; border:1px solid #000; text-align:left;">Date</th>
        <th style="padding:3px 5px; border:1px solid #000; text-align:left;">Customer</th>
        <th style="padding:3px 5px; border:1px solid #000; text-align:left;">Route</th>
        <th style="padding:3px 5px; border:1px solid #000; text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>
      ${includedRows || '<tr><td colspan="5" style="padding:6px; text-align:center; border:1px solid #000;">No invoices included.</td></tr>'}
    </tbody>
  </table>

  <div style="margin-top:14mm; display:flex; justify-content:space-between; font-size:10px;">
    <div style="text-align:center; width:30%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Loader / Godown Staff</div>
    </div>
    <div style="text-align:center; width:30%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Vehicle No.</div>
    </div>
    <div style="text-align:center; width:30%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Authorised Signatory</div>
    </div>
  </div>
</body>
</html>`
}

function buildPickListCss(): string {
  return `
@page {
  size: A4 portrait;
  margin: 10mm;
}
@media print {
  body { padding: 0 !important; }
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
