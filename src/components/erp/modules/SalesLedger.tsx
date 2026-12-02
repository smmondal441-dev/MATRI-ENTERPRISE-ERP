'use client'

import { useState, useMemo, useRef } from 'react'
import { useSales, useCustomers, useAllSaleItems, useProducts, useSettings } from '@/lib/hooks/use-erp'
import { SaleService } from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  formatDate,
  downloadCSV,
  todayISO,
  sortByDateDesc,
} from '@/lib/utils/format'
import { PageHeader, EmptyState, TableSkeleton, SmartEmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent } from '@/components/ui/card'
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
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { useToast } from '@/hooks/use-toast'
import { PrintableDSR } from '@/components/erp/PrintableDSR'
import { SaleEditDialog } from '@/components/erp/modules/SaleEditDialog'
import { PrintableInvoice } from '@/components/erp/modules/SalesBill'
import { useConfirm } from '@/components/erp/ConfirmDialog'
import {
  buildInvoiceHtml,
  buildPrintCss,
  printInvoiceInIframe,
  type PrintFormat,
} from '@/lib/print/printUtils'
import { downloadInvoicePdf } from '@/lib/print/downloadPdf'
import {
  BookOpen,
  Search,
  Trash2,
  Eye,
  Download,
  TrendingUp,
  TrendingDown,
  Printer,
  Pencil,
  WandSparkles,
  RefreshCw,
  FileDown,
  X,
  ClipboardList,
} from 'lucide-react'
import type { Sale, SaleItem, Product } from '@/lib/db/dexie'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

/** Normalize a sale's business date to a "YYYY-MM" bucket key. */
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

export function SalesLedger({
  onEditSale,
  onOpenPickList,
}: {
  onEditSale?: (saleId: number) => void
  onOpenPickList?: (date?: string) => void
} = {}) {
  const sales = useSales()
  const customers = useCustomers()
  const allSaleItems = useAllSaleItems() // non-deleted only
  const products = useProducts() // non-deleted only
  const settings = useSettings()
  const { toast } = useToast()
  const confirm = useConfirm()
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'All' | 'Cash' | 'Credit'>('All')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  // Smart date filter refs — auto-advance focus
  const fromDateRef = useRef<HTMLInputElement>(null)
  const toDateRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  // Month filter (default: All Months so historical records are always visible on load).
  const [monthFilter, setMonthFilter] = useState<string>('all')
  // Company / Brand filter
  const [companyFilter, setCompanyFilter] = useState<string>('all')
  const [viewSale, setViewSale] = useState<{ sale: Sale; items: SaleItem[] } | null>(null)
  // ---- Print/PDF modal state: loads a single sale + items for printing ----
  const [printSale, setPrintSale] = useState<{ sale: Sale; items: SaleItem[] } | null>(null)

  // ---- Cleanup buttons state ----
  const [cleaning, setCleaning] = useState(false)
  const [recalculating, setRecalculating] = useState(false)

  // Upgrade 2 — Edit dialog state. When editSaleId is non-null, the
  // SaleEditDialog is mounted and loads that sale via SaleService.get().
  const [editSaleId, setEditSaleId] = useState<number | null>(null)
  const [editOpen, setEditOpen] = useState(false)

  // ---- DSR Print State ----
  const [dsrOpen, setDsrOpen] = useState(false)
  const [dsrDate, setDsrDate] = useState(todayISO())

  // ---- DSR: sales filtered for the selected date ----
  const dsrSales = useMemo(() => {
    return (sales ?? []).filter((s) => s.date === dsrDate)
  }, [sales, dsrDate])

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

  // ---- Build productId → company_name (trimmed) lookup ----
  const productCompanyMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of products ?? []) {
      if (p.id != null) {
        m.set(String(p.id), (p.company_name ?? '').trim().toLowerCase())
      }
    }
    return m
  }, [products])

  // ---- Build saleId → Set<company_name> lookup from sale_items ----
  // A sale matches a company if at least one of its items belongs to a product
  // with that company_name (case-insensitive, trimmed).
  const saleCompanyMap = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const si of allSaleItems ?? []) {
      const sid = String(si.sale_id)
      const company = productCompanyMap.get(String(si.product_id)) ?? ''
      if (!company) continue
      if (!m.has(sid)) m.set(sid, new Set())
      m.get(sid)!.add(company)
    }
    return m
  }, [allSaleItems, productCompanyMap])

  // ---- Pre-filter by company (so all downstream filters + totals respect it) ----
  const companyFiltered = useMemo(() => {
    if (companyFilter === 'all') return sales ?? []
    const key = companyFilter.trim().toLowerCase()
    return (sales ?? []).filter((s) => {
      if (s.id == null) return false
      const companies = saleCompanyMap.get(String(s.id))
      return companies != null && companies.has(key)
    })
  }, [sales, companyFilter, saleCompanyMap])

  // ---- Available months (newest first) from the company-filtered set ----
  const months = useMemo(() => {
    const set = new Set<string>()
    for (const s of companyFiltered) {
      set.add(monthKeyOf(s))
    }
    return Array.from(set).sort((a, b) => {
      if (a === 'unknown') return 1
      if (b === 'unknown') return -1
      return b.localeCompare(a)
    })
  }, [companyFiltered])

  const filtered = useMemo(() => {
    let list = companyFiltered
    // Month filter (applied first so summary cards + all downstream reflect it)
    if (monthFilter !== 'all') {
      list = list.filter((s) => monthKeyOf(s) === monthFilter)
    }
    if (mode !== 'All') list = list.filter((s) => s.payment_mode === mode)
    if (fromDate) list = list.filter((s) => s.date >= fromDate)
    if (toDate) list = list.filter((s) => s.date <= toDate)
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (s) =>
          s.invoice_no.toLowerCase().includes(q) ||
          s.customer_name.toLowerCase().includes(q)
      )
    }
    // Strict date-wise sorting (newest business date first) — backdated
    // entries sit at their exact date position; `id` DESC is only a
    // tie-breaker for rows sharing the same date.
    return sortByDateDesc(list)
  }, [companyFiltered, monthFilter, mode, fromDate, toDate, search])

  // ---- Separate Profit & Loss totals (for the selected month + filters) ----
  // totalProfit = sum of total_profit where > 0 (profitable invoices)
  // totalLoss   = sum of |total_profit| where < 0 (loss-making invoices, as a positive number)
  const totals = useMemo(() => {
    let revenue = 0
    let totalProfit = 0
    let totalLoss = 0
    for (const s of filtered) {
      revenue += s.total_amount
      if (s.total_profit > 0) {
        totalProfit += s.total_profit
      } else if (s.total_profit < 0) {
        totalLoss += Math.abs(s.total_profit)
      }
    }
    return { revenue, totalProfit, totalLoss }
  }, [filtered])

  const exportCsv = () => {
    const rows: (string | number)[][] = [
      [
        'Date',
        'Invoice No',
        'Customer',
        'Subtotal',
        'CGST',
        'SGST',
        'Total',
        'Payment Mode',
        'Profit',
        'Loss',
        'Net',
        'Margin %',
      ],
      ...filtered.map((s) => [
        s.date,
        s.invoice_no,
        s.customer_name,
        s.subtotal.toFixed(2),
        s.cgst.toFixed(2),
        s.sgst.toFixed(2),
        s.total_amount.toFixed(2),
        s.payment_mode,
        s.total_profit > 0 ? s.total_profit.toFixed(2) : '0',
        s.total_profit < 0 ? Math.abs(s.total_profit).toFixed(2) : '0',
        s.total_profit.toFixed(2),
        s.total_margin_percent.toFixed(2),
      ]),
    ]
    downloadCSV(`sales-ledger-${todayISO()}`, rows)
    toast({ title: 'CSV downloaded', description: `${filtered.length} rows` })
  }

  const removeSale = async (s: Sale) => {
    // Non-blocking confirm dialog (replaces window.confirm). Returns true on
    // Confirm, false on Cancel / Esc / outside-click.
    const ok = await confirm({
      title: `Delete invoice ${s.invoice_no}?`,
      description:
        'This soft-deletes the invoice and moves it to the Recycle Bin. ' +
        'Stock is NOT auto-restored — restore from the Recycle Bin to bring ' +
        'the sale (and its stock deductions) back.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    await SaleService.remove(s.id!)
    toast({ title: 'Invoice deleted', description: s.invoice_no })
  }

  const view = async (s: Sale) => {
    const detail = await SaleService.get(s.id!)
    if (detail) setViewSale(detail)
  }

  // ---- Print/PDF: load the sale + items, open the PrintableInvoice modal ----
  const printInvoice = async (s: Sale) => {
    const detail = await SaleService.get(s.id!)
    if (detail) {
      setPrintSale(detail)
    } else {
      toast({
        title: 'Cannot load invoice',
        description: `Invoice ${s.invoice_no} could not be loaded for printing.`,
        variant: 'destructive',
      })
    }
  }

  // ---- Direct iframe print (fast, no modal) ----
  const quickPrint = async (s: Sale) => {
    const detail = await SaleService.get(s.id!)
    if (!detail) return
    const format: PrintFormat = (settings?.print_format as PrintFormat) || 'half-a4'
    const customer = (customers ?? []).find(
      (c) => String(c.id) === String(s.customer_id)
    )
    const html = buildInvoiceHtml(detail.sale, detail.items as any, customer, format)
    const css = buildPrintCss(format)
    printInvoiceInIframe(html, css)
  }

  // ---- Download PDF (opens print dialog with pre-filled filename) ----
  const downloadPdf = async (s: Sale) => {
    const detail = await SaleService.get(s.id!)
    if (!detail) return
    const format: PrintFormat = (settings?.print_format as PrintFormat) || 'half-a4'
    const customer = (customers ?? []).find(
      (c) => String(c.id) === String(s.customer_id)
    )
    const html = buildInvoiceHtml(detail.sale, detail.items as any, customer, format)
    const css = buildPrintCss(format)
    const partyName = customer?.name ?? s.customer_name
    downloadInvoicePdf(html, css, `${s.invoice_no}_${partyName}`)
  }

  // Upgrade 2 — open the Edit dialog for a sale.
  // When the parent provides `onEditSale` (Universal Editable Bill mode),
  // navigate to SalesBill.tsx with editSaleId. Otherwise fall back to the
  // legacy SaleEditDialog (kept for any callers that don't wire up the
  // navigation callback).
  const edit = (s: Sale) => {
    if (s.id == null) return
    if (onEditSale) {
      onEditSale(s.id)
      return
    }
    setEditSaleId(s.id)
    setEditOpen(true)
  }

  // Upgrade 2 — after a successful edit, refresh the toast confirmation.
  // The live query (useSales) auto-refreshes when IndexedDB changes, so no
  // manual refetch is needed here.
  const onEditSaved = () => {
    toast({ title: 'Ledger refreshed', description: 'Edit saved.' })
  }

  // ---- Clean Duplicate Bill Items ----
  // One-click cleanup of ghost duplicate sale_items left by past edits before
  // the soft-delete fix. Soft-deletes the ghosts + recalculates parent sale
  // totals + schedules sync so Turso is cleaned permanently.
  const cleanDuplicates = async () => {
    setCleaning(true)
    try {
      const result = await SaleService.deduplicateSaleItems()
      if (result.ghostsRemoved === 0) {
        toast({
          title: 'No duplicates found',
          description: `Scanned ${result.salesScanned} invoices — all clean.`,
        })
      } else {
        toast({
          title: 'Duplicate items cleaned',
          description: `Removed ${result.ghostsRemoved} ghost item(s) across ${result.salesRecomputed} invoice(s). Recalculated totals. Queued for sync.`,
        })
      }
    } catch (e) {
      toast({
        title: 'Cleanup failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setCleaning(false)
    }
  }

  // ---- Recalculate Profit (from Product Rates) ----
  // Refreshes every sale_item's purchase_rate from the current Product Master
  // and recomputes item_profit + parent sale total_profit. Use this after
  // correcting a product's purchase rate in Product Master so historical P&L
  // reflects the true cost.
  const recalcProfits = async () => {
    setRecalculating(true)
    try {
      const result = await SaleService.recalculateProfitsFromProductRates()
      if (result.salesUpdated === 0 && result.itemsUpdated === 0) {
        toast({
          title: 'Nothing to update',
          description: 'All bills already use the current Product Master rates.',
        })
      } else {
        toast({
          title: 'Profit recalculated',
          description: `Updated ${result.itemsUpdated} item(s) across ${result.salesUpdated} invoice(s) from current Product Master rates. Queued for sync.`,
        })
      }
    } catch (e) {
      toast({
        title: 'Recalc failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setRecalculating(false)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Sales Entry & Ledger"
        description="Master transaction table for all sales with profit & margin analysis."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* ---- Clean Duplicate Bill Items (with confirmation) ---- */}
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={cleaning}
                  title="Soft-delete ghost duplicate line items left by past edits and recalculate invoice totals"
                >
                  <WandSparkles className="mr-1 h-3.5 w-3.5" />
                  {cleaning ? 'Cleaning…' : 'Clean Duplicate Bill Items'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Clean Duplicate Bill Items?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This scans all active invoices for ghost duplicate line items
                    (exact copies left by past edits before the soft-delete fix),
                    soft-deletes the extras, and recalculates the affected
                    invoices’ totals so they match the clean items 100%. The
                    tombstones are queued for sync to Turso so the cloud data is
                    cleaned permanently. This is safe — legitimate multi-batch
                    line items (different rate or qty) are NOT touched.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={cleaning}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={cleaning}
                    onClick={(e) => {
                      e.preventDefault()
                      cleanDuplicates()
                    }}
                  >
                    {cleaning ? 'Cleaning…' : 'Clean Duplicates'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            {/* ---- Recalculate Profit (from Product Rates) (with confirmation) ---- */}
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={recalculating}
                  title="Recompute every bill's profit from the current Product Master purchase rates"
                >
                  <RefreshCw className="mr-1 h-3.5 w-3.5" />
                  {recalculating ? 'Recalculating…' : 'Recalculate Profit'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Recalculate Profit from Product Rates?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This refreshes every active sale item’s purchase rate from
                    the current Product Master and recomputes item profit +
                    parent invoice total profit. Use this after correcting a
                    product’s purchase rate in Product Master so historical P&L
                    reflects the true cost. Changes are queued for sync to Turso.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={recalculating}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={recalculating}
                    onClick={(e) => {
                      e.preventDefault()
                      recalcProfits()
                    }}
                  >
                    {recalculating ? 'Recalculating…' : 'Recalculate'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <div className="flex items-center gap-1.5">
              <Input
                type="date"
                value={dsrDate}
                onChange={(e) => setDsrDate(e.target.value)}
                className="h-8 w-[140px] text-xs"
              />
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (dsrSales.length === 0) {
                    toast({
                      title: 'No sales for this date',
                      description: `No sales found for ${dsrDate}`,
                      variant: 'destructive',
                    })
                    return
                  }
                  setDsrOpen(true)
                }}
              >
                <Printer className="mr-1 h-3.5 w-3.5" /> Print DSR
              </Button>
              {/* ---- Godown Pick List (Load Sheet) ----
                  Opens the consolidated item-wise pick list pre-filtered to
                  the active DSR date. The modal itself is mounted at the app
                  root (page.tsx) so it can also be opened from the header
                  quick-action bar / Ctrl+K palette. */}
              <Button
                variant="outline"
                size="sm"
                onClick={() => onOpenPickList?.(dsrDate)}
                title="Open the Godown Pick List / Load Sheet (consolidated item-wise pick list for van loading)"
              >
                <ClipboardList className="mr-1 h-3.5 w-3.5" /> Godown Pick List
              </Button>
            </div>
            <Button variant="outline" onClick={exportCsv}>
              <Download className="mr-1 h-4 w-4" /> Export CSV
            </Button>
          </div>
        }
      />

      <Card>
        <CardContent className="p-4">
          {/* ---- Row 1: Search, Month, Company, Mode (4-column responsive grid) ---- */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="relative min-w-0">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search invoice / customer..."
                className="w-full pl-9"
              />
            </div>
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger className="w-full min-w-0">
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
            <Select value={companyFilter} onValueChange={setCompanyFilter}>
              <SelectTrigger className="w-full min-w-0">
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
            <Select value={mode} onValueChange={(v: 'All' | 'Cash' | 'Credit') => setMode(v)}>
              <SelectTrigger className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="All">All Modes</SelectItem>
                <SelectItem value="Cash">Cash Only</SelectItem>
                <SelectItem value="Credit">Credit Only</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* ---- Row 2: From Date, To Date (2-column grid with labels + clear) ---- */}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <div className="min-w-0">
              <Label className="mb-1 block text-xs">From Date</Label>
              <div className="relative">
                <Input
                  ref={fromDateRef}
                  type="date"
                  value={fromDate}
                  onChange={(e) => {
                    setFromDate(e.target.value)
                    // Auto-advance to To Date when a complete date is entered
                    if (e.target.value && toDateRef.current) {
                      toDateRef.current.focus()
                    }
                  }}
                  onKeyDown={(e) => { if (e.key === 'Escape' || e.key === 'Delete') setFromDate('') }}
                  className="w-full pr-7"
                />
                {fromDate && (
                  <button
                    type="button"
                    onClick={() => setFromDate('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    title="Clear date"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="min-w-0">
              <Label className="mb-1 block text-xs">To Date</Label>
              <div className="relative">
                <Input
                  ref={toDateRef}
                  type="date"
                  value={toDate}
                  onChange={(e) => {
                    setToDate(e.target.value)
                    // Auto-advance to Search when a complete date is entered
                    if (e.target.value && searchRef.current) {
                      searchRef.current.focus()
                    }
                  }}
                  onKeyDown={(e) => { if (e.key === 'Escape' || e.key === 'Delete') setToDate('') }}
                  className="w-full pr-7"
                />
                {toDate && (
                  <button
                    type="button"
                    onClick={() => setToDate('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    title="Clear date"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Summary bar — Invoices / Revenue / Total Profit / Total Loss */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SummaryCard label="Invoices" value={String(filtered.length)} />
        <SummaryCard label="Revenue" value={formatINR(totals.revenue)} variant="info" />
        <SummaryCard
          label="Total Profit"
          value={formatINR(totals.totalProfit)}
          variant="success"
        />
        <SummaryCard
          label="Total Loss"
          value={formatINR(totals.totalLoss)}
          variant="danger"
        />
      </div>

      <Card>
        <CardContent className="p-4">
          {sales === undefined ? (
            <TableSkeleton rows={6} cols={10} />
          ) : filtered.length === 0 ? (
            <SmartEmptyState
              totalUnfilteredCount={(sales ?? []).length}
              filteredCount={0}
              isLoading={sales === undefined}
              icon={<BookOpen className="h-6 w-6" />}
              entityName="invoices"
              onReset={() => {
                setMonthFilter('all')
                setMode('All')
                setCompanyFilter('all')
                setSearch('')
                setFromDate('')
                setToDate('')
              }}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Invoice</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Mode</TableHead>
                    <TableHead className="text-right">Subtotal</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                    <TableHead className="text-right">Profit</TableHead>
                    <TableHead className="text-right">Loss</TableHead>
                    <TableHead className="text-right">Margin</TableHead>
                    <TableHead className="sticky-actions text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.slice(0, 200).map((s) => (
                    <TableRow
                      key={s.id}
                      className="cursor-pointer hover:bg-muted/40"
                      title="Double-click to edit"
                      onDoubleClick={() => edit(s)}
                    >
                      <TableCell className="text-xs">{formatDate(s.date)}</TableCell>
                      <TableCell className="font-mono text-xs">{s.invoice_no}</TableCell>
                      <TableCell className="text-sm">{s.customer_name}</TableCell>
                      <TableCell>
                        <span
                          className={
                            'inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ' +
                            (s.payment_mode === 'Cash'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-amber-100 text-amber-700')
                          }
                        >
                          {s.payment_mode}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-xs">{formatINR(s.subtotal)}</TableCell>
                      <TableCell className="text-right text-xs">{formatINR(s.cgst)}</TableCell>
                      <TableCell className="text-right text-xs">{formatINR(s.sgst)}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{formatINR(s.total_amount)}</TableCell>
                      {/* Profit column — green amount or em-dash when not profitable */}
                      <TableCell className="text-right text-xs">
                        {s.total_profit > 0 ? (
                          <span className="inline-flex items-center text-emerald-600">
                            <TrendingUp className="mr-0.5 inline h-3 w-3" />
                            {formatINR(s.total_profit)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      {/* Loss column — red amount or em-dash when no loss */}
                      <TableCell className="text-right text-xs">
                        {s.total_profit < 0 ? (
                          <span className="inline-flex items-center text-red-600">
                            <TrendingDown className="mr-0.5 inline h-3 w-3" />
                            {formatINR(Math.abs(s.total_profit))}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {formatNumber(s.total_margin_percent, 1)}%
                      </TableCell>
                      <TableCell className="sticky-actions text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={(e) => {
                              e.stopPropagation()
                              view(s)
                            }}
                            title="View"
                          >
                            <Eye className="h-3.5 w-3.5" />
                          </Button>
                          {/* Print — opens the single-invoice print modal */}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={(e) => {
                              e.stopPropagation()
                              quickPrint(s)
                            }}
                            title="Print"
                          >
                            <Printer className="h-3.5 w-3.5" />
                          </Button>
                          {/* Download PDF — opens print dialog with pre-filled filename */}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={(e) => {
                              e.stopPropagation()
                              downloadPdf(s)
                            }}
                            title="Download PDF"
                          >
                            <FileDown className="h-3.5 w-3.5" />
                          </Button>
                          {/* Upgrade 2 — Edit action: opens SaleEditDialog */}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={(e) => {
                              e.stopPropagation()
                              edit(s)
                            }}
                            title="Edit"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive"
                            onClick={(e) => {
                              e.stopPropagation()
                              removeSale(s)
                            }}
                            title="Delete"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* View sale detail */}
      <Dialog open={!!viewSale} onOpenChange={(o) => !o && setViewSale(null)}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span>{viewSale?.sale.invoice_no}</span>
              <span className="rounded bg-muted px-2 py-0.5 text-xs">
                {viewSale?.sale.payment_mode}
              </span>
            </DialogTitle>
          </DialogHeader>
          {viewSale && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <Info label="Date" value={formatDate(viewSale.sale.date)} />
                <Info label="Customer" value={viewSale.sale.customer_name} />
                <Info label="Total" value={formatINR(viewSale.sale.total_amount)} />
                <Info label="Profit" value={formatINR(viewSale.sale.total_profit)} />
              </div>
              <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Product</TableHead>
                      <TableHead className="text-right">Qty (Pcs)</TableHead>
                      <TableHead className="text-right">Rate</TableHead>
                      <TableHead className="text-right">GST%</TableHead>
                      <TableHead className="text-right">Taxable</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead className="text-right">Profit</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {viewSale.items.map((it) => (
                      <TableRow key={it.id}>
                        <TableCell className="text-xs">
                          <div className="font-medium">{it.product_name}</div>
                          <div className="font-mono text-[10px] text-muted-foreground">
                            {it.product_sku} · HSN {it.hsn_code}
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-xs">{formatNumber(it.quantity_pcs, 0)}</TableCell>
                        <TableCell className="text-right text-xs">{formatINR(it.rate)}</TableCell>
                        <TableCell className="text-right text-xs">{it.gst_percent}%</TableCell>
                        <TableCell className="text-right text-xs">{formatINR(it.taxable_amount)}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{formatINR(it.total)}</TableCell>
                        <TableCell className="text-right text-xs text-emerald-600">{formatINR(it.item_profit)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ---- Daily Sales Report (DSR) Print Modal ---- */}
      {dsrOpen && (
        <PrintableDSR
          sales={dsrSales}
          customers={customers}
          date={dsrDate}
          onClose={() => setDsrOpen(false)}
        />
      )}

      {/* ---- Upgrade 2 — Sale Edit Dialog ---- */}
      <SaleEditDialog
        saleId={editSaleId}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSaved={onEditSaved}
      />

      {/* ---- Single-invoice Print / PDF modal ----
           Opens when the user clicks the Print icon on a row. Loads the
           sale + items via SaleService.get() and reuses the same
           PrintableInvoice component as SalesBill (POS). */}
      {printSale && (
        <PrintableInvoice
          sale={printSale.sale}
          // Coerce SaleItem[] → SaleDraftItem[] for the printable component.
          // The two types differ only in product_id optionality
          // (SaleItem.product_id?: number vs SaleDraftItem.product_id: number | null)
          // which is purely a TypeScript-level distinction; the runtime shape
          // is identical.
          items={printSale.items.map((it) => ({
            ...it,
            product_id: it.product_id ?? null,
          })) as any}
          store={settings}
          customer={(customers ?? []).find(
            (c) => String(c.id) === String(printSale.sale.customer_id)
          )}
          onClose={() => setPrintSale(null)}
        />
      )}
    </div>
  )
}

function SummaryCard({
  label,
  value,
  variant = 'default',
}: {
  label: string
  value: string
  variant?: 'default' | 'success' | 'danger' | 'info'
}) {
  const styles = {
    default: 'border-border bg-card',
    success: 'border-emerald-200 bg-emerald-50',
    danger: 'border-red-200 bg-red-50',
    info: 'border-sky-200 bg-sky-50',
  }[variant]
  return (
    <div className={`rounded-md border px-3 py-2 ${styles}`}>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-sm font-semibold">{value}</div>
    </div>
  )
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-sm font-medium">{value}</div>
    </div>
  )
}
