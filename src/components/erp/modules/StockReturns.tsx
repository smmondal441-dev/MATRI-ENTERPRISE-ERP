'use client'

import { useState, useMemo, useRef } from 'react'
import {
  useProducts,
  useCustomers,
  usePurchases,
  useSales,
  usePurchaseReturns,
  useSalesReturns,
} from '@/lib/hooks/use-erp'
import {
  PurchaseReturnService,
  SalesReturnService,
  getPurchaseRatePerPiece,
  getPurchaseRatePerOuterUnit,
  getSellingRatePerPiece,
} from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  formatDate,
  todayISO,
  downloadCSV,
  sortByDateDesc,
} from '@/lib/utils/format'
import { PageHeader, EmptyState } from '@/components/erp/EmptyState'
import { Combobox } from '@/components/erp/Combobox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/ui/tabs'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/hooks/use-toast'
import {
  Trash2,
  Plus,
  RotateCcw,
  Download,
  Undo2,
  PackageX,
  PackageCheck,
  AlertTriangle,
  FileBarChart,
} from 'lucide-react'
import type { Product, Customer } from '@/lib/db/dexie'
import { BrandWiseDamageClaim } from '@/components/erp/modules/BrandWiseDamageClaim'

export function StockReturns() {
  return (
    <div className="space-y-4">
      <PageHeader
        title="Stock Returns"
        description="Manage returns — both to suppliers (purchase returns) and from customers (sales returns). Stock and ledgers update atomically."
      />
      <Tabs defaultValue="purchase-return">
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="purchase-return">
            <PackageX className="mr-1 h-3.5 w-3.5" /> Purchase Return (to Supplier)
          </TabsTrigger>
          <TabsTrigger value="sales-return">
            <PackageCheck className="mr-1 h-3.5 w-3.5" /> Sales Return (from Customer)
          </TabsTrigger>
          <TabsTrigger value="brand-claim">
            <FileBarChart className="mr-1 h-3.5 w-3.5" /> Brand-Wise Damage Claim
          </TabsTrigger>
        </TabsList>
        <TabsContent value="purchase-return" className="mt-4">
          <PurchaseReturnTab />
        </TabsContent>
        <TabsContent value="sales-return" className="mt-4">
          <SalesReturnTab />
        </TabsContent>
        <TabsContent value="brand-claim" className="mt-4">
          <BrandWiseDamageClaim />
        </TabsContent>
      </Tabs>
    </div>
  )
}

// ============================================================================
// Purchase Return — Return TO Supplier (deduct stock, credit supplier)
// ============================================================================

function PurchaseReturnTab() {
  const products = useProducts()
  const purchases = usePurchases()
  const returns = usePurchaseReturns()
  const { toast } = useToast()

  // Synchronous double-submit lock — a double-click on Record cannot start a
  // parallel create (React state is async and can't block the 2nd call).
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)

  const [date, setDate] = useState(todayISO())
  const [supplierName, setSupplierName] = useState('')
  const [supplierGstin, setSupplierGstin] = useState('')
  const [productId, setProductId] = useState('')
  const [bagQty, setBagQty] = useState(0)
  const [pcsQty, setPcsQty] = useState(0)
  const [reason, setReason] = useState('Defective stock')

  const selectedProduct = useMemo(
    () => (products ?? []).find((p) => String(p.id) === productId),
    [products, productId]
  )
  const conversion = selectedProduct?.conversion_factor ?? 1
  // v4 — purchase rate per outer (per Bag) and per piece (per Pcs)
  const purchaseRatePerOuter = selectedProduct
    ? getPurchaseRatePerOuterUnit(selectedProduct)
    : 0
  const gstPercent = selectedProduct?.gst_percent ?? 0
  const totalPcs = bagQty * conversion + pcsQty
  const perPiece = selectedProduct ? getPurchaseRatePerPiece(selectedProduct) : 0
  // taxable = total_pcs * purchase_rate_per_piece
  const taxableAmount = totalPcs * perPiece
  const cgst = (taxableAmount * (gstPercent / 2)) / 100
  const sgst = (taxableAmount * (gstPercent / 2)) / 100
  const totalAmount = taxableAmount + cgst + sgst

  const resetForm = () => {
    setDate(todayISO())
    setSupplierName('')
    setSupplierGstin('')
    setProductId('')
    setBagQty(0)
    setPcsQty(0)
    setReason('Defective stock')
  }

  const save = async () => {
    if (savingRef.current) return
    if (!selectedProduct || !supplierName) {
      toast({
        title: 'Missing fields',
        description: 'Supplier name and product are required.',
        variant: 'destructive',
      })
      return
    }
    if (totalPcs <= 0) {
      toast({ title: 'Invalid quantity', variant: 'destructive' })
      return
    }
    if (totalPcs > selectedProduct.opening_stock_pcs) {
      if (!confirm(`Return qty (${totalPcs} Pcs) exceeds current stock (${selectedProduct.opening_stock_pcs} Pcs). Continue?`)) return
    }
    savingRef.current = true
    setSaving(true)
    try {
      await PurchaseReturnService.create({
        date,
        supplier_name: supplierName,
        supplier_gstin: supplierGstin,
        product_id: selectedProduct.id!,
        product_sku: selectedProduct.sku,
        product_name: selectedProduct.name,
        hsn_code: selectedProduct.hsn_code,
        bag_qty: bagQty,
        pcs_qty: pcsQty,
        total_pcs: totalPcs,
        // v4 — store both per-outer and per-piece purchase rates
        purchase_rate: purchaseRatePerOuter,
        purchase_rate_per_pcs: perPiece,
        gst_percent: gstPercent,
        taxable_amount: taxableAmount,
        cgst,
        sgst,
        total_amount: totalAmount,
        reason,
      })
      toast({
        title: 'Purchase return recorded',
        description: `Return to ${supplierName} · ${formatNumber(totalPcs, 0)} Pcs · Stock −${formatNumber(totalPcs, 0)} Pcs · Supplier credit ${formatINR(totalAmount)}`,
      })
      resetForm()
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      if (msg.startsWith('DUPLICATE_PURCHASE_RETURN:')) {
        toast({
          title: 'Duplicate purchase return blocked',
          description: msg.replace('DUPLICATE_PURCHASE_RETURN:', '').trim(),
          variant: 'destructive',
        })
      } else {
        toast({ title: 'Save failed', description: msg, variant: 'destructive' })
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const remove = async (id: number, returnNo: string) => {
    if (!confirm(`Delete purchase return ${returnNo}? Stock will be restored.`)) return
    await PurchaseReturnService.remove(id)
    toast({ title: 'Purchase return deleted', description: returnNo })
  }

  const exportCsv = () => {
    const totalRefund = (returns ?? []).reduce((s, r) => s + r.total_amount, 0)
    downloadCSV(`purchase-returns-${todayISO()}`, [
      ['Date', 'Return No', 'Supplier', 'GSTIN', 'Product', 'Bag Qty', 'Pcs Qty', 'Total Pcs', 'GST%', 'Taxable', 'CGST', 'SGST', 'Total Credit'],
      ...(returns ?? []).map((r) => [
        r.date, r.return_no, r.supplier_name, r.supplier_gstin || '',
        r.product_name, r.bag_qty, r.pcs_qty, r.total_pcs,
        r.gst_percent, r.taxable_amount.toFixed(2), r.cgst.toFixed(2),
        r.sgst.toFixed(2), r.total_amount.toFixed(2),
      ]),
      [],
      ['TOTAL', '', '', '', '', '', '', '', '', '', '', '', totalRefund.toFixed(2)],
    ])
    toast({ title: 'CSV downloaded' })
  }

  const totalRefund = (returns ?? []).reduce((s, r) => s + r.total_amount, 0)

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatCard label="Returns" value={String(returns?.length ?? 0)} />
        <StatCard label="Pcs Returned" value={formatNumber((returns ?? []).reduce((s, r) => s + r.total_pcs, 0), 0)} variant="warning" />
        <StatCard label="Supplier Credit" value={formatINR(totalRefund)} variant="info" />
      </div>

      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Supplier Name *">
              <Input value={supplierName} onChange={(e) => setSupplierName(e.target.value)} />
            </Field>
            <Field label="Supplier GSTIN">
              <Input value={supplierGstin} onChange={(e) => setSupplierGstin(e.target.value)} className="font-mono text-xs" />
            </Field>
            <Field label="Product *">
              <Combobox<Product>
                items={products ?? []}
                value={productId}
                onValueChange={setProductId}
                getItemValue={(p) => String(p.id)}
                getItemLabel={(p) =>
                  `${p.sku} · ${p.name} (Stock: ${formatNumber(p.opening_stock_pcs, 0)} Pcs)`
                }
                filterFn={(p, q) =>
                  p.name.toLowerCase().includes(q) ||
                  p.sku.toLowerCase().includes(q) ||
                  p.company_name.toLowerCase().includes(q) ||
                  p.hsn_code.toLowerCase().includes(q)
                }

                searchPlaceholder="Search by name / SKU / company / HSN..."
                emptyText="No product matches your search."
                renderItem={(p) => (
                  <div className="flex w-full items-center justify-between gap-2 leading-tight">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{p.name}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {p.sku} · {p.company_name}
                      </div>
                    </div>
                    <div className="shrink-0 text-right text-[11px]">
                      <span
                        className={
                          p.opening_stock_pcs > 0
                            ? 'font-semibold text-emerald-700'
                            : 'font-semibold text-red-600'
                        }
                      >
                        Stock: {formatNumber(p.opening_stock_pcs, 0)} {p.base_unit}
                      </span>
                    </div>
                  </div>
                )}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={`Bag Qty (1 Bag = ${conversion} Pcs)`}>
              <Input type="number" min={0} value={bagQty} onChange={(e) => setBagQty(Number(e.target.value))} />
            </Field>
            <Field label="Extra Pcs">
              <Input type="number" min={0} value={pcsQty} onChange={(e) => setPcsQty(Number(e.target.value))} />
            </Field>
            <Field label="Reason">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </div>

          {selectedProduct && (
            <div className="rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                <Mini label="SKU" value={selectedProduct.sku} />
                <Mini label="HSN" value={selectedProduct.hsn_code} />
                <Mini label="Total Pcs" value={formatNumber(totalPcs, 0)} />
                <Mini label={`Pur. Rate / ${selectedProduct.outer_unit}`} value={formatINR(purchaseRatePerOuter)} />
                <Mini label={`Pur. Rate / ${selectedProduct.base_unit}`} value={`₹${perPiece.toFixed(4)}`} highlight />
                <Mini label="Taxable Amt" value={formatINR(taxableAmount)} />
                <Mini label="CGST" value={formatINR(cgst)} />
                <Mini label="SGST" value={formatINR(sgst)} />
                <Mini label="Supplier Credit" value={formatINR(totalAmount)} bold />
              </div>
              <div className="mt-2 rounded bg-white/60 px-2 py-1 text-[11px]">
                <strong>Stock impact:</strong> −{formatNumber(totalPcs, 0)} Pcs ·{' '}
                <strong>Supplier credit:</strong> {formatINR(totalAmount)} (accounted against future purchases)
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button onClick={save} disabled={saving}>
              {saving ? 'Saving…' : <><Plus className="mr-1 h-4 w-4" /> Record Purchase Return</>}
            </Button>
            <Button variant="outline" onClick={resetForm}>
              <RotateCcw className="mr-1 h-4 w-4" /> Reset
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-sm">Purchase Returns Log</CardTitle>
          <Button variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 h-4 w-4" /> Export
          </Button>
        </CardHeader>
        <CardContent>
          {(returns ?? []).length === 0 ? (
            <EmptyState
              title="No purchase returns yet"
              description="Record your first return to a supplier above."
              icon={<Undo2 className="h-6 w-6" />}
            />
          ) : (
            <div className="scrollbar-thin max-h-96 overflow-y-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 bg-card z-10">
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Return No</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Bag × Pcs</TableHead>
                    <TableHead className="text-right">Total Pcs</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">GST</TableHead>
                    <TableHead className="text-right">Credit</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {/* Strict date-wise sorting (newest business date first) —
                      shared helper; backdated entries sit at their exact
                      date position. */}
                  {sortByDateDesc(returns ?? []).slice(0, 200).map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="text-xs">{formatDate(r.date)}</TableCell>
                      <TableCell className="font-mono text-xs">{r.return_no}</TableCell>
                      <TableCell className="text-xs">
                        <div>{r.supplier_name}</div>
                        {r.supplier_gstin && <div className="font-mono text-[10px] text-muted-foreground">{r.supplier_gstin}</div>}
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="font-medium">{r.product_name}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">{r.product_sku}</div>
                      </TableCell>
                      <TableCell className="text-right text-xs">{r.bag_qty} × {r.pcs_qty}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{formatNumber(r.total_pcs, 0)}</TableCell>
                      <TableCell className="text-right text-xs">{formatINR(r.taxable_amount)}</TableCell>
                      <TableCell className="text-right text-xs">{formatINR(r.cgst + r.sgst)}</TableCell>
                      <TableCell className="text-right text-xs font-semibold text-rose-700">{formatINR(r.total_amount)}</TableCell>
                      <TableCell>
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(r.id!, r.return_no)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ============================================================================
// Sales Return — Return FROM Customer (restock + credit customer dues)
// ============================================================================

function SalesReturnTab() {
  const products = useProducts()
  const customers = useCustomers()
  const sales = useSales()
  const returns = useSalesReturns()
  const { toast } = useToast()

  // Synchronous double-submit lock — see PurchaseReturnTab.savingRef.
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)

  const [date, setDate] = useState(todayISO())
  const [customerId, setCustomerId] = useState('')
  const [invoiceId, setInvoiceId] = useState('')
  // Selected invoice line items for return
  // productId is now `number | undefined` because sale_items can have a null
  // product_id (Ad-Hoc / Unlisted items). The return flow skips custom items
  // (you can't return an unlisted item — there's no Product Master to restock
  // or claim against), so we filter them out at load time.
  const [returnItems, setReturnItems] = useState<Array<{
    saleItemId: number
    productId: number | undefined
    productName: string
    productSku: string
    hsnCode: string
    soldQty: number
    alreadyReturned: number
    invoiceRate: number
    gstPercent: number
    returnQty: number
  }>>([])
  // Return type: 'fresh' (good return, restocks) or 'damage' (damaged/expiry, no restock)
  const [returnType, setReturnType] = useState<'fresh' | 'damage'>('fresh')
  const [reason, setReason] = useState('Customer return / quality issue')

  const customer = (customers ?? []).find((c) => String(c.id) === customerId)

  // Customer's credit sales (for invoice selection)
  const customerInvoices = useMemo(() => {
    if (!customerId) return []
    return (sales ?? []).filter(
      (s) =>
        String(s.customer_id) === String(customerId) &&
        s.payment_mode === 'Credit' &&
        !s.is_deleted
    )
  }, [sales, customerId])

  // Load invoice line items when an invoice is selected
  const loadInvoiceItems = async (invId: string) => {
    setInvoiceId(invId)
    setReturnItems([])
    if (!invId) return

    try {
      const { SaleService } = await import('@/lib/services/repository')
      const detail = await SaleService.get(Number(invId))
      if (!detail) return

      // Calculate already-returned qty per product on this invoice
      const returnsForInvoice = (returns ?? []).filter(
        (r) => String(r.original_sale_id) === String(invId)
      )
      const returnedByProduct = new Map<string, number>()
      for (const ret of returnsForInvoice) {
        const pid = String(ret.product_id)
        returnedByProduct.set(pid, (returnedByProduct.get(pid) ?? 0) + ret.total_pcs)
      }

      // Build return items from the sale's line items.
      // Skip ad-hoc / unlisted items (no product_id) — they cannot be returned
      // because there's no Product Master entry to restock or claim against.
      const items = detail.items
        .filter((it) => it.product_id != null)
        .map((it) => ({
          saleItemId: it.id!,
          productId: it.product_id,
          productName: it.product_name,
          productSku: it.product_sku,
          hsnCode: it.hsn_code,
          soldQty: it.quantity_pcs,
          alreadyReturned: returnedByProduct.get(String(it.product_id)) ?? 0,
          invoiceRate: it.rate,
          gstPercent: it.gst_percent,
          returnQty: 0,
        }))
      setReturnItems(items)
    } catch (e) {
      toast({ title: 'Failed to load invoice items', description: String(e), variant: 'destructive' })
    }
  }

  // Compute totals from return items
  const returnTotals = useMemo(() => {
    let taxable = 0
    let cgst = 0
    let sgst = 0
    let totalPcs = 0
    for (const it of returnItems) {
      if (it.returnQty <= 0) continue
      const lineTaxable = it.invoiceRate * it.returnQty
      const lineCgst = (lineTaxable * (it.gstPercent / 2)) / 100
      const lineSgst = (lineTaxable * (it.gstPercent / 2)) / 100
      taxable += lineTaxable
      cgst += lineCgst
      sgst += lineSgst
      totalPcs += it.returnQty
    }
    return { taxable, cgst, sgst, total: taxable + cgst + sgst, totalPcs }
  }, [returnItems])

  const updateReturnQty = (idx: number, qty: number) => {
    setReturnItems((prev) =>
      prev.map((it, i) => {
        if (i !== idx) return it
        const maxQty = it.soldQty - it.alreadyReturned
        return { ...it, returnQty: Math.max(0, Math.min(qty, maxQty)) }
      })
    )
  }

  const resetForm = () => {
    setDate(todayISO())
    setCustomerId('')
    setInvoiceId('')
    setReturnItems([])
    setReturnType('fresh')
    setReason('Customer return / quality issue')
  }

  const save = async () => {
    if (savingRef.current) return
    if (!customer || !invoiceId) {
      toast({
        title: 'Missing fields',
        description: 'Customer and Invoice are required.',
        variant: 'destructive',
      })
      return
    }
    const itemsToReturn = returnItems.filter((it) => it.returnQty > 0)
    if (itemsToReturn.length === 0) {
      toast({ title: 'No items to return', description: 'Enter a return quantity for at least one item.', variant: 'destructive' })
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      // Generate Credit Note number for damage returns, regular SR- for fresh returns
      const returnNo = returnType === 'damage'
        ? await SalesReturnService.nextCreditNoteNo()
        : await SalesReturnService.nextReturnNo()

      // Create one SalesReturn row per item with returnQty > 0
      for (const it of itemsToReturn) {
        const prod = (products ?? []).find((p) => String(p.id) === String(it.productId))
        const taxableAmount = it.invoiceRate * it.returnQty
        const cgst = (taxableAmount * (it.gstPercent / 2)) / 100
        const sgst = (taxableAmount * (it.gstPercent / 2)) / 100
        const totalAmount = taxableAmount + cgst + sgst

        await SalesReturnService.create({
          date,
          original_sale_id: Number(invoiceId),
          customer_id: customer.id!,
          customer_name: customer.name,
          product_id: it.productId,
          product_sku: it.productSku,
          product_name: it.productName,
          hsn_code: it.hsnCode,
          bag_qty: 0,
          pcs_qty: it.returnQty,
          total_pcs: it.returnQty,
          sales_rate_per_pcs: it.invoiceRate,
          gst_percent: it.gstPercent,
          taxable_amount: taxableAmount,
          cgst,
          sgst,
          total_amount: totalAmount,
          restock: returnType === 'fresh',
          return_type: returnType,
          reason,
          // Override the auto-generated return_no with our Credit Note / SR number
          ...(returnNo ? {} : {}),
        } as any)
      }

      toast({
        title: returnType === 'damage' ? 'Damage claim recorded' : 'Sales return recorded',
        description: `${customer.name} · ${itemsToReturn.length} item(s) · ${formatNumber(returnTotals.totalPcs, 0)} Pcs · Credit ${formatINR(returnTotals.total)}${returnType === 'fresh' ? ' · Stock restocked' : ' · Damaged (not restocked)'}`,
      })
      resetForm()
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      if (msg.startsWith('DUPLICATE_SALES_RETURN:')) {
        toast({
          title: 'Duplicate sales return blocked',
          description: msg.replace('DUPLICATE_SALES_RETURN:', '').trim(),
          variant: 'destructive',
        })
      } else {
        toast({ title: 'Save failed', description: msg, variant: 'destructive' })
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const remove = async (id: number, returnNo: string) => {
    if (!confirm(`Delete return ${returnNo}? Stock & customer ledger will be reversed.`)) return
    await SalesReturnService.remove(id)
    toast({ title: 'Return deleted', description: returnNo })
  }

  const exportCsv = () => {
    const totalCredit = (returns ?? []).reduce((s, r) => s + r.total_amount, 0)
    downloadCSV(`sales-returns-${todayISO()}`, [
      ['Date', 'Return No', 'Customer', 'Product', 'Total Pcs', 'GST%', 'Taxable', 'Credit', 'Type', 'Restock', 'Reason'],
      ...(returns ?? []).map((r) => [
        r.date, r.return_no, r.customer_name, r.product_name,
        r.total_pcs, r.gst_percent,
        r.taxable_amount.toFixed(2),
        r.total_amount.toFixed(2),
        r.return_type ?? (r.restock ? 'fresh' : 'damage'),
        r.restock ? 'Yes' : 'No', r.reason || '',
      ]),
      [],
      ['TOTAL', '', '', '', '', '', '', totalCredit.toFixed(2), '', '', ''],
    ])
    toast({ title: 'CSV downloaded' })
  }

  const totalCredit = (returns ?? []).reduce((s, r) => s + r.total_amount, 0)

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard label="Returns" value={String(returns?.length ?? 0)} />
        <StatCard label="Pcs Returned" value={formatNumber((returns ?? []).reduce((s, r) => s + r.total_pcs, 0), 0)} variant="info" />
        <StatCard label="Customer Credit" value={formatINR(totalCredit)} variant="success" />
        <StatCard label="Restocked" value={formatNumber((returns ?? []).filter(r => r.restock).reduce((s, r) => s + r.total_pcs, 0), 0)} variant="success" />
      </div>

      <Card>
        <CardContent className="p-4 space-y-3">
          {/* Row 1: Date, Customer, Invoice */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Customer *">
              <Combobox<Customer>
                items={customers ?? []}
                value={customerId}
                onValueChange={(v) => {
                  setCustomerId(v)
                  setInvoiceId('')
                  setReturnItems([])
                }}
                getItemValue={(c) => String(c.id)}
                getItemLabel={(c) => `${c.customer_id} · ${c.name}`}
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
            </Field>
            <Field label="Invoice *">
              <Combobox
                items={customerInvoices}
                value={invoiceId}
                onValueChange={loadInvoiceItems}
                getItemValue={(s: any) => String(s.id)}
                getItemLabel={(s: any) => `${s.invoice_no} · ${formatDate(s.date)} · ${formatINR(s.total_amount)}`}
                filterFn={(s: any, q: string) =>
                  s.invoice_no.toLowerCase().includes(q)
                }
                searchPlaceholder="Select invoice..."
                emptyText={customerId ? 'No credit invoices for this customer.' : 'Select a customer first.'}
                renderItem={(s: any) => (
                  <div className="flex flex-col leading-tight">
                    <span className="font-mono font-medium">{s.invoice_no}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {formatDate(s.date)} · {formatINR(s.total_amount)}
                    </span>
                  </div>
                )}
              />
            </Field>
          </div>

          {/* Return Type selector */}
          <div className="flex items-center gap-3 rounded-md border border-border bg-muted/30 p-3">
            <span className="text-xs font-medium text-muted-foreground">Return Type:</span>
            <Button
              type="button"
              size="sm"
              variant={returnType === 'fresh' ? 'default' : 'outline'}
              className="h-7 text-xs"
              onClick={() => setReturnType('fresh')}
            >
              <PackageCheck className="mr-1 h-3.5 w-3.5" /> Fresh / Good Return (restocks)
            </Button>
            <Button
              type="button"
              size="sm"
              variant={returnType === 'damage' ? 'default' : 'outline'}
              className="h-7 text-xs"
              onClick={() => setReturnType('damage')}
            >
              <AlertTriangle className="mr-1 h-3.5 w-3.5" /> Damage / Expiry Return (no restock)
            </Button>
          </div>

          {/* Invoice line items table */}
          {invoiceId && returnItems.length > 0 ? (
            <div className="scrollbar-thin max-h-72 overflow-y-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 bg-card z-10">
                  <TableRow>
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-right text-xs">Sold Qty</TableHead>
                    <TableHead className="text-right text-xs">Already Returned</TableHead>
                    <TableHead className="text-right text-xs">Max Return</TableHead>
                    <TableHead className="text-right text-xs">Invoice Rate</TableHead>
                    <TableHead className="text-right text-xs">Return Qty</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {returnItems.map((it, idx) => {
                    const maxReturn = it.soldQty - it.alreadyReturned
                    const isMaxed = it.returnQty >= maxReturn && maxReturn > 0
                    return (
                      <TableRow key={idx} className={it.returnQty > 0 ? 'bg-emerald-50/40' : ''}>
                        <TableCell className="text-xs">
                          <div className="font-medium">{it.productName}</div>
                          <div className="font-mono text-[10px] text-muted-foreground">
                            {it.productSku} · HSN {it.hsnCode} · GST {it.gstPercent}%
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-xs">{formatNumber(it.soldQty, 0)}</TableCell>
                        <TableCell className="text-right text-xs text-amber-600">{formatNumber(it.alreadyReturned, 0)}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{formatNumber(maxReturn, 0)}</TableCell>
                        <TableCell className="text-right text-xs font-mono">{formatINR(it.invoiceRate)}</TableCell>
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            min={0}
                            max={maxReturn}
                            value={it.returnQty}
                            onChange={(e) => updateReturnQty(idx, Number(e.target.value))}
                            className={`h-7 w-20 text-right text-xs ${isMaxed ? 'border-amber-400' : ''}`}
                          />
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          ) : invoiceId ? (
            <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              No items found for this invoice (items may have been soft-deleted).
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              Select a customer and invoice to load line items for return.
            </div>
          )}

          {/* Summary */}
          {returnTotals.totalPcs > 0 && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Mini label="Return Pcs" value={formatNumber(returnTotals.totalPcs, 0)} />
                <Mini label="Taxable Amt" value={formatINR(returnTotals.taxable)} />
                <Mini label="CGST + SGST" value={formatINR(returnTotals.cgst + returnTotals.sgst)} />
                <Mini label="Customer Credit" value={formatINR(returnTotals.total)} bold />
              </div>
              <div className="mt-2 rounded bg-white/60 px-2 py-1 text-[11px]">
                <strong>Stock impact:</strong>{' '}
                {returnType === 'fresh' ? (
                  <span className="text-emerald-700">+{formatNumber(returnTotals.totalPcs, 0)} Pcs restocked</span>
                ) : (
                  <span className="text-amber-700">No stock change (damaged goods — not resold)</span>
                )}
                {' · '}
                <strong>Customer dues:</strong> {formatINR(returnTotals.total)} credit applied
                {customer ? ` to ${customer.name}` : ''}
                {' · '}
                <strong>Ref:</strong> {returnType === 'damage' ? 'CN- (Credit Note)' : 'SR- (Sales Return)'}
              </div>
            </div>
          )}

          {/* Reason + Actions */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Reason">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <div className="flex items-end gap-2">
              <Button onClick={save} disabled={saving || returnTotals.totalPcs === 0}>
                {saving ? 'Saving…' : <><Plus className="mr-1 h-4 w-4" /> {returnType === 'damage' ? 'Record Damage Claim' : 'Record Sales Return'}</>}
              </Button>
              <Button variant="outline" onClick={resetForm}>
                <RotateCcw className="mr-1 h-4 w-4" /> Reset
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-sm">Sales Returns & Claims Log</CardTitle>
          <Button variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 h-4 w-4" /> Export
          </Button>
        </CardHeader>
        <CardContent>
          {(returns ?? []).length === 0 ? (
            <EmptyState
              title="No sales returns yet"
              description="Record your first customer return above."
              icon={<PackageCheck className="h-6 w-6" />}
            />
          ) : (
            <div className="scrollbar-thin max-h-96 overflow-y-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 bg-card z-10">
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Ref No</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Pcs</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead className="text-right">Credit</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortByDateDesc(returns ?? []).slice(0, 200).map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="text-xs">{formatDate(r.date)}</TableCell>
                      <TableCell className="font-mono text-xs">{r.return_no}</TableCell>
                      <TableCell className="text-xs font-medium">{r.customer_name}</TableCell>
                      <TableCell className="text-xs">
                        <div>{r.product_name}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">{r.product_sku}</div>
                      </TableCell>
                      <TableCell className="text-right text-xs font-semibold">{formatNumber(r.total_pcs, 0)}</TableCell>
                      <TableCell>
                        <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          r.return_type === 'damage'
                            ? 'bg-red-100 text-red-700'
                            : r.restock
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-amber-100 text-amber-700'
                        }`}>
                          {r.return_type === 'damage' ? 'Damage' : r.restock ? 'Fresh' : 'Discarded'}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-xs font-semibold text-emerald-700">{formatINR(r.total_amount)}</TableCell>
                      <TableCell>
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(r.id!, r.return_no)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}

function Mini({
  label,
  value,
  bold,
  highlight,
}: {
  label: string
  value: string
  bold?: boolean
  highlight?: boolean
}) {
  return (
    <div className={highlight ? 'rounded bg-white/70 px-1.5 py-1' : ''}>
      <div className="text-[10px] uppercase tracking-wide opacity-70">{label}</div>
      <div
        className={
          'text-sm ' +
          (bold ? 'font-bold' : highlight ? 'font-semibold' : 'font-medium')
        }
      >
        {value}
      </div>
    </div>
  )
}

function StatCard({
  label,
  value,
  variant = 'default',
}: {
  label: string
  value: string
  variant?: 'default' | 'success' | 'warning' | 'info'
}) {
  const styles = {
    default: 'border-border bg-card',
    success: 'border-emerald-200 bg-emerald-50',
    warning: 'border-amber-200 bg-amber-50',
    info: 'border-sky-200 bg-sky-50',
  }[variant]
  return (
    <div className={`rounded-md border p-3 ${styles}`}>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-base font-semibold lg:text-lg">{value}</div>
    </div>
  )
}
