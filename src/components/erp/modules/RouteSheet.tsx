'use client'

import { useState, useMemo } from 'react'
import {
  useSales,
  useAllSaleItems,
  useProducts,
  useCustomers,
  useCollections,
  useSalesReturns,
  useDues,
} from '@/lib/hooks/use-erp'
import {
  formatINR,
  formatNumber,
  formatDate,
  todayISO,
} from '@/lib/utils/format'
import { PageHeader, EmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { useToast } from '@/hooks/use-toast'
import {
  Truck,
  Printer,
  Wallet,
  Route as RouteIcon,
} from 'lucide-react'
import type { Product, Customer } from '@/lib/db/dexie'

export function RouteSheet() {
  const sales = useSales()
  const allSaleItems = useAllSaleItems()
  const products = useProducts()
  const customers = useCustomers()
  const collections = useCollections()
  const returns = useSalesReturns()
  const dues = useDues()
  const { toast } = useToast()

  const [date, setDate] = useState(todayISO())
  const [routeFilter, setRouteFilter] = useState<string>('all')

  // ---- Unique routes from customers ----
  const routes = useMemo(() => {
    const set = new Set<string>()
    ;(customers ?? []).forEach((c) => {
      const r = (c.route ?? c.route_area ?? '').trim()
      if (r) set.add(r)
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [customers])

  // ---- Customer map for route lookup ----
  const customerMap = useMemo(() => {
    const m = new Map<string, { name: string; phone: string; route: string }>()
    for (const c of customers ?? []) {
      if (c.id != null) {
        m.set(String(c.id), {
          name: c.name,
          phone: c.phone || '',
          route: (c.route ?? c.route_area ?? '').trim(),
        })
      }
    }
    return m
  }, [customers])

  // ---- Product map for company/conversion lookup ----
  const productMap = useMemo(() => {
    const m = new Map<string, Product>()
    for (const p of products ?? []) {
      if (p.id != null) m.set(String(p.id), p)
    }
    return m
  }, [products])

  // ---- Filter sales by date + route ----
  const filteredSales = useMemo(() => {
    return (sales ?? []).filter((s) => {
      if (s.is_deleted) return false
      if (s.date !== date) return false
      if (routeFilter === 'all') return true
      if (routeFilter === 'unassigned') {
        const cust = customerMap.get(String(s.customer_id))
        return !cust?.route
      }
      const cust = customerMap.get(String(s.customer_id))
      return cust?.route === routeFilter
    })
  }, [sales, date, routeFilter, customerMap])

  // ---- Van Load Sheet: aggregate line items by company + product ----
  const loadSheetData = useMemo(() => {
    const filteredSaleIds = new Set(filteredSales.map((s) => String(s.id)))
    const relevantItems = (allSaleItems ?? []).filter((si) =>
      filteredSaleIds.has(String(si.sale_id))
    )

    // Group by product_id, then aggregate
    const byProduct = new Map<string, {
      product: Product
      totalPcs: number
      invoiceValue: number
    }>()

    for (const si of relevantItems) {
      const pid = String(si.product_id)
      const prod = productMap.get(pid)
      if (!prod) continue
      let agg = byProduct.get(pid)
      if (!agg) {
        agg = { product: prod, totalPcs: 0, invoiceValue: 0 }
        byProduct.set(pid, agg)
      }
      agg.totalPcs += si.quantity_pcs || 0
      agg.invoiceValue += si.total || 0
    }

    // Group by company, then list products
    const byCompany = new Map<string, typeof loadSheetRows>()
    const loadSheetRows = Array.from(byProduct.values()).map((agg) => {
      const p = agg.product
      const cf = Number(p.conversion_factor) || 1
      const safeCf = cf > 0 ? cf : 1
      const isLoose = Boolean(p.is_loose)
      const peti = isLoose ? 0 : Math.floor(agg.totalPcs / safeCf)
      const loosePcs = isLoose ? agg.totalPcs : agg.totalPcs - peti * safeCf
      return {
        company: p.company_name,
        productName: p.name,
        sku: p.sku,
        outerUnit: p.outer_unit,
        baseUnit: p.base_unit,
        conversionFactor: safeCf,
        isLoose,
        peti,
        loosePcs,
        totalPcs: agg.totalPcs,
        invoiceValue: agg.invoiceValue,
      }
    })

    // Sort by company then product name
    loadSheetRows.sort((a, b) => {
      if (a.company !== b.company) return a.company.localeCompare(b.company)
      return a.productName.localeCompare(b.productName)
    })

    return loadSheetRows
  }, [filteredSales, allSaleItems, productMap])

  // ---- Collection Sheet: customers on route with bill or pending due ----
  const collectionSheetData = useMemo(() => {
    // Customers on this route
    const routeCustomers = (customers ?? []).filter((c) => {
      if (c.is_deleted) return false
      if (routeFilter === 'all') return true
      if (routeFilter === 'unassigned') {
        return !((c.route ?? c.route_area ?? '').trim())
      }
      return (c.route ?? c.route_area ?? '').trim() === routeFilter
    })

    // Today's bills per customer
    const billsByCustomer = new Map<string, { invoiceNo: string; amount: number }[]>()
    for (const s of filteredSales) {
      const cid = String(s.customer_id)
      if (!billsByCustomer.has(cid)) billsByCustomer.set(cid, [])
      billsByCustomer.get(cid)!.push({ invoiceNo: s.invoice_no, amount: s.total_amount })
    }

    // Dues per customer
    const duesMap = new Map<string, number>()
    for (const d of dues ?? []) {
      if (d.customer.id != null) {
        duesMap.set(String(d.customer.id), Math.max(0, d.closing_dues))
      }
    }

    // Returns per customer on this date
    const returnsByCustomer = new Map<string, number>()
    for (const r of returns ?? []) {
      if (r.date === date) {
        const cid = String(r.customer_id)
        returnsByCustomer.set(cid, (returnsByCustomer.get(cid) ?? 0) + r.total_amount)
      }
    }

    // Collections per customer on this date
    const collectedByCustomer = new Map<string, number>()
    for (const c of collections ?? []) {
      if (c.date === date) {
        const cid = String(c.customer_id)
        collectedByCustomer.set(cid, (collectedByCustomer.get(cid) ?? 0) + c.amount)
      }
    }

    return routeCustomers
      .map((c) => {
        const cid = String(c.id)
        const todayBills = billsByCustomer.get(cid) ?? []
        const todayBillTotal = todayBills.reduce((s, b) => s + b.amount, 0)
        const prevDue = (duesMap.get(cid) ?? 0) - todayBillTotal
        const totalCollectible = Math.max(0, (duesMap.get(cid) ?? 0))
        const collectedToday = collectedByCustomer.get(cid) ?? 0
        const returnsToday = returnsByCustomer.get(cid) ?? 0
        // Include if has bill today OR has pending due
        if (todayBills.length === 0 && totalCollectible <= 0) return null
        return {
          customer: c,
          todayBills,
          todayBillTotal,
          prevDue: Math.max(0, prevDue),
          totalCollectible,
          collectedToday,
          returnsToday,
        }
      })
      .filter(Boolean) as Array<{
        customer: Customer
        todayBills: { invoiceNo: string; amount: number }[]
        todayBillTotal: number
        prevDue: number
        totalCollectible: number
        collectedToday: number
        returnsToday: number
      }>
  }, [customers, routeFilter, filteredSales, dues, returns, collections, date])

  // ---- Print handlers ----
  const printLoadSheet = () => {
    const html = buildLoadSheetHtml(loadSheetData, date, routeFilter === 'all' ? 'All Routes' : routeFilter === 'unassigned' ? 'Unassigned' : routeFilter)
    printHtml(html)
  }

  const printCollectionSheet = () => {
    const html = buildCollectionSheetHtml(collectionSheetData, date, routeFilter === 'all' ? 'All Routes' : routeFilter === 'unassigned' ? 'Unassigned' : routeFilter)
    printHtml(html)
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Route Load & Collection"
        description="Van load sheet (product dispatch) and route collection sheet for delivery staff."
      />

      {/* ---- Filters ---- */}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 pt-4">
          <div>
            <Label className="mb-1 block text-xs">Date</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-40" />
          </div>
          <div>
            <Label className="mb-1 block text-xs">Route / Area</Label>
            <Select value={routeFilter} onValueChange={setRouteFilter}>
              <SelectTrigger className="w-48 text-xs">
                <SelectValue placeholder="All Routes" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Routes</SelectItem>
                {routes.map((r) => (
                  <SelectItem key={r} value={r}>{r}</SelectItem>
                ))}
                <SelectItem value="unassigned">Unassigned (No Route)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      <Tabs defaultValue="load-sheet">
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="load-sheet">
            <Truck className="mr-1 h-3.5 w-3.5" /> Van Load Sheet
          </TabsTrigger>
          <TabsTrigger value="collection-sheet">
            <Wallet className="mr-1 h-3.5 w-3.5" /> Collection Sheet
          </TabsTrigger>
        </TabsList>

        {/* ---- Tab 1: Van Load Sheet ---- */}
        <TabsContent value="load-sheet" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-sm">
                Van Load Sheet — {formatDate(date)}
                {routeFilter !== 'all' && ` · ${routeFilter === 'unassigned' ? 'Unassigned' : routeFilter}`}
              </CardTitle>
              <Button variant="outline" size="sm" onClick={printLoadSheet} disabled={loadSheetData.length === 0}>
                <Printer className="mr-1 h-3.5 w-3.5" /> Print Van Load Sheet
              </Button>
            </CardHeader>
            <CardContent>
              {loadSheetData.length === 0 ? (
                <EmptyState
                  title="No sales on this date/route"
                  description="Van load sheet is empty for the selected filters."
                  icon={<Truck className="h-6 w-6" />}
                />
              ) : (
                <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-xs">Company</TableHead>
                        <TableHead className="text-xs">Product</TableHead>
                        <TableHead className="text-xs">SKU</TableHead>
                        <TableHead className="text-right text-xs">Peti/Bag</TableHead>
                        <TableHead className="text-right text-xs">Loose Pcs</TableHead>
                        <TableHead className="text-right text-xs">Total Pcs</TableHead>
                        <TableHead className="text-right text-xs">Invoice Value</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {loadSheetData.map((row, i) => (
                        <TableRow key={i}>
                          <TableCell className="text-xs font-semibold">{row.company}</TableCell>
                          <TableCell className="text-xs">{row.productName}</TableCell>
                          <TableCell className="font-mono text-[10px] text-muted-foreground">{row.sku}</TableCell>
                          <TableCell className="text-right text-xs font-semibold">
                            {row.isLoose ? '—' : `${formatNumber(row.peti, 0)} ${row.outerUnit}`}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {formatNumber(row.loosePcs, 0)} {row.baseUnit}
                          </TableCell>
                          <TableCell className="text-right text-xs font-semibold">{formatNumber(row.totalPcs, 0)}</TableCell>
                          <TableCell className="text-right text-xs font-semibold text-emerald-600">{formatINR(row.invoiceValue)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ---- Tab 2: Collection Sheet ---- */}
        <TabsContent value="collection-sheet" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-sm">
                Collection Sheet — {formatDate(date)}
                {routeFilter !== 'all' && ` · ${routeFilter === 'unassigned' ? 'Unassigned' : routeFilter}`}
              </CardTitle>
              <Button variant="outline" size="sm" onClick={printCollectionSheet} disabled={collectionSheetData.length === 0}>
                <Printer className="mr-1 h-3.5 w-3.5" /> Print Collection Sheet
              </Button>
            </CardHeader>
            <CardContent>
              {collectionSheetData.length === 0 ? (
                <EmptyState
                  title="No customers on this route/date"
                  description="No customers with bills or pending dues for the selected filters."
                  icon={<Wallet className="h-6 w-6" />}
                />
              ) : (
                <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-xs">Shop Name & Phone</TableHead>
                        <TableHead className="text-right text-xs">Today's Bill</TableHead>
                        <TableHead className="text-right text-xs">Previous Due</TableHead>
                        <TableHead className="text-right text-xs">Total Collectible</TableHead>
                        <TableHead className="text-right text-xs">Cash Recd</TableHead>
                        <TableHead className="text-right text-xs">UPI</TableHead>
                        <TableHead className="text-right text-xs">Return/Dmg</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {collectionSheetData.map((row) => (
                        <TableRow key={row.customer.id}>
                          <TableCell>
                            <div className="text-xs font-medium">{row.customer.name}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {row.customer.phone || '—'}
                              {row.todayBills.length > 0 && ` · ${row.todayBills.map((b) => b.invoiceNo).join(', ')}`}
                            </div>
                          </TableCell>
                          <TableCell className="text-right text-xs font-semibold text-emerald-600">
                            {row.todayBillTotal > 0 ? formatINR(row.todayBillTotal) : '—'}
                          </TableCell>
                          <TableCell className="text-right text-xs text-amber-600">
                            {row.prevDue > 0 ? formatINR(row.prevDue) : '—'}
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold">
                            {formatINR(row.totalCollectible)}
                          </TableCell>
                          <TableCell className="text-right">
                            <Input type="number" className="h-7 w-20 text-right text-xs" placeholder="—" />
                          </TableCell>
                          <TableCell className="text-right">
                            <Input type="number" className="h-7 w-20 text-right text-xs" placeholder="—" />
                          </TableCell>
                          <TableCell className="text-right text-xs text-purple-600">
                            {row.returnsToday > 0 ? `−${formatINR(row.returnsToday)}` : '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}

// ---- Print helpers ----
function printHtml(html: string) {
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.style.left = '-9999px'
  document.body.appendChild(iframe)
  iframe.onload = () => {
    const doc = iframe.contentDocument
    if (!doc) return
    doc.open()
    doc.write(html)
    doc.close()
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setTimeout(() => {
          iframe.contentWindow?.focus()
          iframe.contentWindow?.print()
        }, 100)
      })
    })
    iframe.contentWindow?.addEventListener('afterprint', () => {
      setTimeout(() => { try { document.body.removeChild(iframe) } catch { /* */ } }, 200)
    })
    setTimeout(() => { try { document.body.removeChild(iframe) } catch { /* */ } }, 10000)
  }
  iframe.src = 'about:blank'
}

function buildLoadSheetHtml(rows: any[], date: string, route: string): string {
  const rowsHtml = rows.map((r) => `
    <tr>
      <td>${r.company}</td>
      <td>${r.productName}</td>
      <td>${r.sku}</td>
      <td style="text-align:right;">${r.isLoose ? '—' : r.peti + ' ' + r.outerUnit}</td>
      <td style="text-align:right;">${r.loosePcs} ${r.baseUnit}</td>
      <td style="text-align:right;font-weight:bold;">${r.totalPcs}</td>
      <td style="text-align:right;">₹${r.invoiceValue.toFixed(2)}</td>
    </tr>
  `).join('')
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
@page { size: A4 portrait; margin: 10mm; }
body { font-family: Arial, sans-serif; font-size: 11px; color: #000; }
h2 { text-align: center; margin: 0; }
.sub { text-align: center; font-size: 10px; margin-bottom: 3mm; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 0.5pt solid #000; padding: 2pt 4pt; font-size: 10px; }
th { background: #f0f0f0; font-weight: bold; }
.signatures { margin-top: 15mm; display: flex; justify-content: space-between; }
.sig { text-align: center; font-size: 10px; }
.sig-line { border-top: 1px solid #000; margin-top: 10mm; padding-top: 1mm; }
</style></head><body>
<h2>MATRI ENTERPRISE</h2>
<div class="sub">Van Load Sheet — ${formatDate(date)} · Route: ${route}</div>
<table>
<thead><tr><th>Company</th><th>Product</th><th>SKU</th><th style="text-align:right;">Peti/Bag</th><th style="text-align:right;">Loose Pcs</th><th style="text-align:right;">Total Pcs</th><th style="text-align:right;">Value</th></tr></thead>
<tbody>${rowsHtml}</tbody>
</table>
<div class="signatures">
  <div class="sig"><div class="sig-line">Storekeeper Signature</div></div>
  <div class="sig"><div class="sig-line">Delivery Staff Signature</div></div>
</div>
</body></html>`
}

function buildCollectionSheetHtml(rows: any[], date: string, route: string): string {
  const rowsHtml = rows.map((r) => `
    <tr>
      <td>${r.customer.name}<br><span style="font-size:9px;">${r.customer.phone || ''}</span></td>
      <td style="text-align:right;">${r.todayBillTotal > 0 ? '₹' + r.todayBillTotal.toFixed(2) : '—'}</td>
      <td style="text-align:right;">${r.prevDue > 0 ? '₹' + r.prevDue.toFixed(2) : '—'}</td>
      <td style="text-align:right;font-weight:bold;">₹${r.totalCollectible.toFixed(2)}</td>
      <td style="text-align:center;">______</td>
      <td style="text-align:center;">______</td>
      <td style="text-align:center;">${r.returnsToday > 0 ? '−₹' + r.returnsToday.toFixed(2) : '—'}</td>
    </tr>
  `).join('')
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
@page { size: A4 portrait; margin: 10mm; }
body { font-family: Arial, sans-serif; font-size: 11px; color: #000; }
h2 { text-align: center; margin: 0; }
.sub { text-align: center; font-size: 10px; margin-bottom: 3mm; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 0.5pt solid #000; padding: 2pt 4pt; font-size: 10px; }
th { background: #f0f0f0; }
.signatures { margin-top: 15mm; text-align: center; font-size: 10px; }
.sig-line { border-top: 1px solid #000; margin-top: 10mm; padding-top: 1mm; width: 40%; display: inline-block; }
</style></head><body>
<h2>MATRI ENTERPRISE</h2>
<div class="sub">Route Collection Sheet — ${formatDate(date)} · Route: ${route}</div>
<table>
<thead><tr><th>Shop Name & Phone</th><th style="text-align:right;">Today's Bill</th><th style="text-align:right;">Prev Due</th><th style="text-align:right;">Total Collectible</th><th>Cash</th><th>UPI</th><th>Return/Dmg</th></tr></thead>
<tbody>${rowsHtml}</tbody>
</table>
<div class="signatures"><div class="sig-line">Delivery Staff Signature</div></div>
</body></html>`
}
