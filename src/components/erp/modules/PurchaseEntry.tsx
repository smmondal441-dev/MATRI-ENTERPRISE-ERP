'use client'

// ============================================================================
// Purchase Entry — Multi-item Vendor Invoice (Tally/SAP style)
// ----------------------------------------------------------------------------
// A single vendor invoice (lorry load) contains multiple products. This
// module captures the shared invoice header (Vendor, Invoice No, Date) once,
// then lets the user add multiple products to a cart, each with its own
// qty / rate / GST / MFG / Expiry. A single "Save Purchase Invoice" button
// calls PurchaseService.createBatch() which creates N Purchase rows sharing
// the same bill_no, bumps stock per item, and updates each product's
// purchase rate to the latest batch rate.
//
// Cart respects is_loose:
//   - Packaged: shows "Bag Qty" + "Extra Pcs" inputs
//   - Loose: shows a single "Qty (Kg/Gm)" input (bag_qty forced to 0)
// ============================================================================

import { useState, useMemo, useRef, useCallback, useEffect } from 'react'
import { useProducts, usePurchases } from '@/lib/hooks/use-erp'
import {
  PurchaseService,
  ProductService,
  getPurchaseRatePerOuterUnit,
  type PurchaseDraftItem,
} from '@/lib/services/repository'
import {
  scanImageOnline,
  scanImageOffline,
  buildScanLines,
  type ScanLine,
  type ScanResult,
} from '@/lib/ocr/invoiceScanner'
import {
  formatINR,
  formatNumber,
  formatDate,
  todayISO,
  normalizeDateKey,
  sortByDateDesc,
  toBaseGrams,
  calcGramAmount,
  calcDecimalLine,
  round2,
} from '@/lib/utils/format'
import Decimal from 'decimal.js'
import type { Product } from '@/lib/db/dexie'
import { PageHeader, EmptyState, TableSkeleton, SmartEmptyState } from '@/components/erp/EmptyState'
import { Combobox } from '@/components/erp/Combobox'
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
import { useToast } from '@/hooks/use-toast'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Trash2,
  Truck,
  Plus,
  RotateCcw,
  AlertTriangle,
  Save,
  X,
  Receipt,
  Pencil,
  Search,
  CalendarX,
  ScanLine as ScanIcon,
  Camera,
  Upload,
  Loader2,
  CheckCircle2,
  PlusCircle,
  Video,
  VideoOff,
} from 'lucide-react'
import { useEnterNavigation } from '@/hooks/use-enter-navigation'
import { useConfirm } from '@/components/erp/ConfirmDialog'

// ---- Cart line interface ----
// Each line = one product in the vendor invoice cart. qty is captured as
// bag_qty + pcs_qty (packaged) OR a single weight qty (loose). The line
// computes its own taxable / CGST / SGST / total based on the editable
// purchase_rate (per outer unit or per Kg for loose).
interface PurchaseCartLine {
  uid: string
  product: Product
  bagQty: number // 0 for loose products
  pcsQty: number // loose: this IS the qty in Kg/Gm; packaged: extra pcs
  purchaseRate: number // editable — per outer unit (Bag) or per Kg (loose)
  gstPercent: number // defaults to product's gst_percent
  mfgDate: string
  expiryDate: string
}

export function PurchaseEntry() {
  const products = useProducts()
  const purchases = usePurchases()
  const { toast } = useToast()
  const confirm = useConfirm()

  // ---- Enter-key navigation + Ctrl+Enter save ----
  // Enter inside any input/select advances focus to the next field; on the
  // last field it triggers saveInvoice(). Ctrl+Enter (or Cmd+Enter) saves
  // from anywhere in the form. The hook is scoped to the form via the
  // data-enter-scope attribute on the wrapper div below.
  //
  // STALE-CLOSURE FIX: the window keydown listener used to capture the
  // FIRST-render saveInvoice (deps []), so a Ctrl+Enter later saved a
  // purchase built from STALE state. saveInvoiceRef now always points at
  // the latest render's function so the listener never goes stale.
  const saveInvoiceRef = useRef<((opts?: { allowDuplicate?: boolean }) => Promise<void>) | null>(null)
  const { onKeyDown: onEnterKeyDown } = useEnterNavigation({
    onSubmit: () => { void saveInvoiceRef.current?.() },
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        void saveInvoiceRef.current?.()
      }
    }
    // Bind on window so Ctrl+Enter works even when focus is on a Combobox
    // trigger or outside the form's enter-scope.
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ---- Shared invoice header (master section) ----
  const [date, setDate] = useState(todayISO())
  const [billNo, setBillNo] = useState('')
  const [supplierName, setSupplierName] = useState('')
  const [supplierGstin, setSupplierGstin] = useState('')

  // ---- Cart (detail section) ----
  const [cart, setCart] = useState<PurchaseCartLine[]>([])

  // ---- Computed cart items (live tax/GST math via Decimal) ----
  // Each line computes: totalPcs, taxable, CGST, SGST, total based on the
  // editable purchaseRate + qty + gstPercent. Uses Decimal (ROUND_HALF_UP)
  // for all currency math so ₹700 / 240 = ₹2.92 (not ₹2.9166666666666665).
  // For loose products, the rate is per Kg and qty is in Kg — the Decimal
  // multiply keeps fractional Kg amounts exact (0.5 × 200 = 100.00).
  // This feeds both the cart table display AND the createBatch() payload.
  const computedItems: PurchaseDraftItem[] = useMemo(() => {
    return cart.map((line) => {
      const p = line.product
      const cf = Number(p.conversion_factor) || 1
      const bagQty = p.is_loose ? 0 : line.bagQty
      const pcsQty = line.pcsQty
      // ---- Integer Gram & Dynamic conversion_factor Qty Math ----
      // Packaged: totalPcs = bagQty × conversion_factor + pcsQty (integer Pcs)
      // Loose: totalPcs = pcsQty (in Kg — the base_unit for loose products)
      const totalPcs = p.is_loose ? pcsQty : bagQty * cf + pcsQty
      // ---- Exact Purchase Rate & GST via Decimal ----
      // purchaseRate is per outer unit (Bag) for packaged, per Kg for loose.
      // taxable = totalPcs × (purchaseRate / cf)
      // For loose, cf=1 so taxable = pcsQty × purchaseRate (per Kg × Kg).
      // Decimal division + multiply keeps the rate exact: ₹432 / 48 = ₹9.00.
      const purchaseRatePerPiece = cf > 0
        ? new Decimal(line.purchaseRate).div(cf).toNumber()
        : line.purchaseRate
      const taxableAmount = round2(
        new Decimal(totalPcs).times(purchaseRatePerPiece)
      )
      const cgst = round2(
        new Decimal(taxableAmount).times(line.gstPercent / 2).div(100)
      )
      const sgst = round2(
        new Decimal(taxableAmount).times(line.gstPercent / 2).div(100)
      )
      const totalAmount = round2(
        new Decimal(taxableAmount).plus(cgst).plus(sgst)
      )
      return {
        product_id: p.id!,
        product_sku: p.sku,
        product_name: p.name,
        hsn_code: p.hsn_code,
        bag_qty: bagQty,
        pcs_qty: pcsQty,
        total_pcs: totalPcs,
        purchase_rate: line.purchaseRate,
        gst_percent: line.gstPercent,
        taxable_amount: taxableAmount,
        cgst,
        sgst,
        total_amount: totalAmount,
        mfg_date: line.mfgDate || undefined,
        expiry_date: line.expiryDate || undefined,
      }
    })
  }, [cart])

  // ---- Grand totals (sum across all cart lines via Decimal) ----
  // Decimal accumulation prevents float drift when summing many 2dp
  // currency values (0.1 + 0.2 = 0.30000000000000004 in native JS).
  const totals = useMemo(() => {
    let taxableAcc = new Decimal(0)
    let cgstAcc = new Decimal(0)
    let sgstAcc = new Decimal(0)
    let totalAcc = new Decimal(0)
    let totalPcsAcc = 0
    for (const i of computedItems) {
      taxableAcc = taxableAcc.plus(i.taxable_amount)
      cgstAcc = cgstAcc.plus(i.cgst)
      sgstAcc = sgstAcc.plus(i.sgst)
      totalAcc = totalAcc.plus(i.total_amount)
      totalPcsAcc += i.total_pcs
    }
    return {
      taxable: round2(taxableAcc),
      cgst: round2(cgstAcc),
      sgst: round2(sgstAcc),
      total: round2(totalAcc),
      items: computedItems.length,
      totalPcs: totalPcsAcc,
    }
  }, [computedItems])

  // ---- Add product to cart ----
  const addProductToCart = (productId: string) => {
    const prod = (products ?? []).find((p) => String(p.id) === productId)
    if (!prod) return
    const prodIdStr = String(prod.id)
    setCart((prev) => {
      const existing = prev.find((l) => String(l.product.id) === prodIdStr)
      if (existing) {
        // Already in cart — bump bag qty by 1 (packaged) or pcs by 1 (loose)
        return prev.map((l) =>
          String(l.product.id) === prodIdStr
            ? {
                ...l,
                bagQty: l.product.is_loose ? 0 : l.bagQty + 1,
              }
            : l
        )
      }
      // New line — default purchase rate to product's current rate, gst to
      // product's gst_percent. User can edit both in the cart.
      return [
        ...prev,
        {
          uid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          product: prod,
          bagQty: prod.is_loose ? 0 : 1,
          pcsQty: 0,
          purchaseRate: getPurchaseRatePerOuterUnit(prod),
          gstPercent: prod.gst_percent,
          mfgDate: '',
          expiryDate: '',
        },
      ]
    })
  }

  // ---- Cart line updaters ----
  const updateBagQty = (uid: string, qty: number) => {
    setCart((prev) =>
      prev.map((l) =>
        l.uid === uid ? { ...l, bagQty: Math.max(0, qty) } : l
      )
    )
  }
  const updatePcsQty = (uid: string, qty: number) => {
    setCart((prev) =>
      prev.map((l) =>
        l.uid === uid ? { ...l, pcsQty: Math.max(0, qty) } : l
      )
    )
  }
  const updateRate = (uid: string, rate: number) => {
    setCart((prev) =>
      prev.map((l) =>
        l.uid === uid ? { ...l, purchaseRate: Math.max(0, rate) } : l
      )
    )
  }
  const updateGst = (uid: string, gst: number) => {
    setCart((prev) =>
      prev.map((l) =>
        l.uid === uid ? { ...l, gstPercent: Math.max(0, gst) } : l
      )
    )
  }
  const updateMfg = (uid: string, val: string) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, mfgDate: val } : l))
    )
  }
  const updateExpiry = (uid: string, val: string) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, expiryDate: val } : l))
    )
  }
  const removeLine = (uid: string) => {
    setCart((prev) => prev.filter((l) => l.uid !== uid))
  }

  const resetForm = () => {
    setDate(todayISO())
    setBillNo('')
    setSupplierName('')
    setSupplierGstin('')
    setCart([])
  }

  // ---- Scan Bill / Rate List modal state ----
  const [scanOpen, setScanOpen] = useState(false)
  const [scanMode, setScanMode] = useState<'auto' | 'offline'>('auto')
  const [scanning, setScanning] = useState(false)
  const [scanLines, setScanLines] = useState<ScanLine[]>([])
  const [scanHeader, setScanHeader] = useState<{ supplier: string; invoiceNo: string; date: string }>(
    { supplier: '', invoiceNo: '', date: '' }
  )
  const [confirming, setConfirming] = useState(false)
  const [offlineFallback, setOfflineFallback] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // ---- Webcam state ----
  const [webcamActive, setWebcamActive] = useState(false)
  const webcamStreamRef = useRef<MediaStream | null>(null)
  const webcamVideoRef = useRef<HTMLVideoElement>(null)
  const webcamCanvasRef = useRef<HTMLCanvasElement>(null)

  // ---- Webcam: start camera stream ----
  const startWebcam = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      })
      webcamStreamRef.current = stream
      if (webcamVideoRef.current) {
        webcamVideoRef.current.srcObject = stream
        await webcamVideoRef.current.play().catch(() => {})
      }
      setWebcamActive(true)
    } catch (e: any) {
      toast({
        title: 'Webcam unavailable',
        description: e?.message || 'Could not access camera. Check browser permissions or use file upload instead.',
        variant: 'destructive',
      })
    }
  }

  // ---- Webcam: stop all tracks ----
  const stopWebcam = () => {
    if (webcamStreamRef.current) {
      webcamStreamRef.current.getTracks().forEach((t) => t.stop())
      webcamStreamRef.current = null
    }
    if (webcamVideoRef.current) {
      webcamVideoRef.current.srcObject = null
    }
    setWebcamActive(false)
  }

  // ---- Webcam: capture a snapshot from the video frame ----
  const captureSnapshot = () => {
    const video = webcamVideoRef.current
    const canvas = webcamCanvasRef.current
    if (!video || !canvas) return
    const w = video.videoWidth || 1280
    const h = video.videoHeight || 720
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(video, 0, 0, w, h)
    canvas.toBlob((blob) => {
      if (blob) {
        const file = new File([blob], `webcam-snapshot-${Date.now()}.png`, { type: 'image/png' })
        stopWebcam()
        handleScanFile(file)
      }
    }, 'image/png', 0.95)
  }

  // ---- Handle file selection → run OCR ----
  const handleScanFile = async (file: File) => {
    setScanning(true)
    setScanLines([])
    setOfflineFallback(false)
    try {
      let result: ScanResult
      let usedOfflineFallback = false
      if (scanMode === 'auto' && typeof navigator !== 'undefined' && navigator.onLine) {
        // Try Vision AI first, fall back to offline on failure
        try {
          result = await scanImageOnline(file)
          if (result.noApiKey) {
            usedOfflineFallback = true
          }
        } catch (e: any) {
          usedOfflineFallback = true
          const noApiKey = (e as any)?.noApiKey === true
          toast({
            title: noApiKey
              ? 'No Vision AI API key — using offline OCR'
              : 'Vision AI failed, using offline OCR',
            description: noApiKey
              ? 'Add GEMINI_API_KEY in .env.local / Vercel for 99% AI accuracy on wholesale bills.'
              : 'Could not reach the Vision AI service. Falling back to Tesseract offline scan.',
          })
          result = await scanImageOffline(file)
        }
      } else {
        usedOfflineFallback = true
        result = await scanImageOffline(file)
      }
      setOfflineFallback(usedOfflineFallback)

      if (!result.items || result.items.length === 0) {
        toast({
          title: 'No items detected',
          description: 'Could not extract any line items from the image. Try a clearer photo or manual entry.',
          variant: 'destructive',
        })
        setScanning(false)
        return
      }

      // Build editable scan lines with product matching
      const lines = buildScanLines(result, products ?? [])
      setScanLines(lines)
      setScanHeader({
        supplier: result.supplier_name || '',
        invoiceNo: result.invoice_no || '',
        date: result.invoice_date || '',
      })
      toast({
        title: 'Scan complete',
        description: `${lines.length} item(s) detected. Review and edit before loading.`,
      })
    } catch (e) {
      toast({
        title: 'Scan failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setScanning(false)
    }
  }

  // ---- Update a scan line field ----
  const updateScanLine = (uid: string, patch: Partial<ScanLine>) => {
    setScanLines((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, ...patch } : l))
    )
  }

  // ---- Override the product match for a scan line ----
  const overrideScanMatch = (uid: string, productId: string) => {
    if (!productId) {
      // Switch to NEW
      updateScanLine(uid, {
        match: { product: null, isNew: true, confidence: 'low' },
      })
      return
    }
    const prod = (products ?? []).find((p) => String(p.id) === productId)
    if (prod) {
      updateScanLine(uid, {
        match: { product: prod, isNew: false, confidence: 'high' },
        purchase_rate: getPurchaseRatePerOuterUnit(prod),
        gst_percent: prod.gst_percent,
      })
    }
  }

  // ---- Remove a scan line ----
  const removeScanLine = (uid: string) => {
    setScanLines((prev) => prev.filter((l) => l.uid !== uid))
  }

  // ---- Add a blank scan line (manual add in the preview) ----
  const addBlankScanLine = () => {
    setScanLines((prev) => [
      ...prev,
      {
        uid: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        article_code: '',
        raw_name: '',
        hsn_code: '',
        quantity: 1,
        unit: 'Bag',
        purchase_rate: 0,
        mrp: 0,
        gst_percent: 0,
        match: { product: null, isNew: true, confidence: 'low' },
        newCompanyName: '',
        newOuterUnit: 'Bag',
        newConversionFactor: 1,
        newSellingRate: 0,
      },
    ])
  }

  // ---- Confirm & Load into Purchase ----
  // Sequentially creates NEW products (await nextSku + create one at a time
  // so each gets a unique sequential SKU), then populates the PurchaseEntry cart.
  const confirmAndLoad = async () => {
    if (scanLines.length === 0) return
    setConfirming(true)
    try {
      const newCartLines: PurchaseCartLine[] = []

      // ---- Sequential loop: create NEW products one at a time ----
      // We use `for...of` (NOT Promise.all) because nextSku() reads the max
      // existing SKU + 1 — parallel calls would all read the same max and
      // produce duplicate SKUs.
      for (const line of scanLines) {
        let product: Product

        if (line.match.isNew || !line.match.product) {
          // ---- Create a new product ----
          const sku = await ProductService.nextSku()
          const isLoose = /kg|gm/i.test(line.newOuterUnit)
          const baseUnit = isLoose ? line.newOuterUnit : 'Pcs'
          const outerUnit = isLoose ? baseUnit : (line.newOuterUnit || 'Bag')
          const cf = isLoose ? 1 : (Number(line.newConversionFactor) || 1)
          const purchaseRatePerOuterUnit = Number(line.purchase_rate) || 0
          const sellingRatePerPiece = Number(line.newSellingRate) || 0

          const newId = await ProductService.create({
            sku,
            company_name: line.newCompanyName || 'Unknown',
            name: line.raw_name || `Product ${sku}`,
            category: '',
            hsn_code: line.hsn_code || '',
            base_unit: baseUnit,
            outer_unit: outerUnit,
            conversion_factor: cf,
            pack_size: '',
            is_loose: isLoose,
            purchase_rate_per_outer_unit: purchaseRatePerOuterUnit,
            purchase_rate_per_piece: cf > 0 ? purchaseRatePerOuterUnit / cf : 0,
            selling_rate_per_piece: sellingRatePerPiece,
            selling_rate_per_outer_unit: sellingRatePerPiece * cf,
            gst_percent: Number(line.gst_percent) || 0,
            opening_stock_pcs: 0,
          })
          // Fetch the newly created product so we have the full object
          product = (products ?? []).find((p) => String(p.id) === String(newId)) ?? {
            id: newId,
            sku,
            company_name: line.newCompanyName || 'Unknown',
            name: line.raw_name || `Product ${sku}`,
            hsn_code: line.hsn_code || '',
            base_unit: baseUnit,
            outer_unit: outerUnit,
            conversion_factor: cf,
            is_loose: isLoose,
            purchase_rate_per_outer_unit: purchaseRatePerOuterUnit,
            purchase_rate_per_piece: cf > 0 ? purchaseRatePerOuterUnit / cf : 0,
            selling_rate_per_piece: sellingRatePerPiece,
            selling_rate_per_outer_unit: sellingRatePerPiece * cf,
            purchase_rate: purchaseRatePerOuterUnit,
            sales_rate: sellingRatePerPiece * cf,
            purchase_rate_per_pcs: cf > 0 ? purchaseRatePerOuterUnit / cf : 0,
            sales_rate_per_pcs: sellingRatePerPiece,
            gst_percent: Number(line.gst_percent) || 0,
            opening_stock_pcs: 0,
            created_at: new Date().toISOString(),
            isSynced: false,
            synced_at: null,
          }
        } else {
          product = line.match.product
        }

        // ---- Build the cart line ----
        const isLoose = Boolean(product.is_loose)
        const bagQty = isLoose ? 0 : (Number(line.quantity) || 1)
        const pcsQty = isLoose ? (Number(line.quantity) || 0) : 0
        newCartLines.push({
          uid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + newCartLines.length,
          product,
          bagQty,
          pcsQty,
          purchaseRate: Number(line.purchase_rate) || getPurchaseRatePerOuterUnit(product),
          gstPercent: Number(line.gst_percent) || product.gst_percent,
          mfgDate: '',
          expiryDate: '',
        })
      }

      // ---- Populate the PurchaseEntry cart + header ----
      setCart(newCartLines)
      if (scanHeader.supplier) setSupplierName(scanHeader.supplier)
      if (scanHeader.invoiceNo) setBillNo(scanHeader.invoiceNo)
      if (scanHeader.date) setDate(scanHeader.date)

      toast({
        title: 'Items loaded into Purchase',
        description: `${newCartLines.length} item(s) loaded. Review the cart and click Save Purchase Invoice.`,
      })
      setScanOpen(false)
      setScanLines([])
      setScanHeader({ supplier: '', invoiceNo: '', date: '' })
    } catch (e) {
      toast({
        title: 'Load failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setConfirming(false)
    }
  }

  // ---- Close scan modal + reset ----
  const closeScanModal = () => {
    stopWebcam()
    setScanOpen(false)
    setScanLines([])
    setScanHeader({ supplier: '', invoiceNo: '', date: '' })
    setOfflineFallback(false)
  }

  // ---- Save: validates header + cart, then calls createBatch ----
  // ---- In-flight double-submit lock (synchronous useRef guard) ----
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)

  const saveInvoice = async (opts?: { allowDuplicate?: boolean }) => {
    if (savingRef.current) return
    if (!supplierName) {
      toast({
        title: 'Missing invoice details',
        description:
          'Vendor Name is required. Invoice Number may be left blank for cash purchases (no vendor bill).',
        variant: 'destructive',
      })
      return
    }
    if (cart.length === 0) {
      toast({
        title: 'Empty cart',
        description: 'Add at least one product to the purchase invoice.',
        variant: 'destructive',
      })
      return
    }
    // Check every line has qty > 0
    const emptyLines = computedItems.filter((i) => i.total_pcs <= 0)
    if (emptyLines.length > 0) {
      toast({
        title: 'Invalid quantity',
        description: `${emptyLines.length} line(s) have zero quantity. Enter bag or pcs qty > 0.`,
        variant: 'destructive',
      })
      return
    }
    // Soft warning for missing MFG/Expiry on lines (FEFO depends on these)
    const missingDates = cart.filter((l) => !l.mfgDate || !l.expiryDate)
    if (missingDates.length > 0) {
      const proceed = await confirm({
        title: 'Missing MFG / Expiry date',
        description:
          `${missingDates.length} of ${cart.length} item(s) are missing MFG or Expiry date. ` +
          'Inventory FEFO / near-expiry alerts depend on these dates. Save anyway?',
        confirmLabel: 'Save anyway',
      })
      if (!proceed) return
    }
    savingRef.current = true
    setSaving(true)
    try {
      const ids = await PurchaseService.createBatch({
        bill_no: billNo,
        date,
        supplier_name: supplierName,
        supplier_gstin: supplierGstin || undefined,
        items: computedItems,
        // Duplicate override — only set on the operator-confirmed retry.
        allowDuplicate: opts?.allowDuplicate === true,
      })
      toast({
        title: 'Purchase invoice saved',
        description: `${billNo} · ${ids.length} item(s) · ${formatINR(totals.total)}`,
      })
      resetForm()
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      const isDupExact = msg.startsWith('DUPLICATE_PURCHASE:')
      const isDupNear = msg.startsWith('DUPLICATE_PURCHASE_NEAR:')
      if ((isDupExact || isDupNear) && opts?.allowDuplicate !== true) {
        // Clear warning confirmation naming the conflicting supplier, bill
        // no, date and amount — the operator must explicitly confirm before
        // a potential duplicate purchase is saved (genuine repeat purchases
        // are NOT silently blocked). NEAR = same bill + date but a
        // fuzzy-similar supplier spelling (e.g. 'S D Enterprise' vs
        // 'S D Enterprice') — shown as a review modal so the operator can
        // correct the spelling instead of confirming.
        savingRef.current = false
        const proceed = await confirm({
          title: isDupNear
            ? 'Similar supplier spelling on an existing bill'
            : 'Possible duplicate purchase',
          description:
            msg
              .replace('DUPLICATE_PURCHASE_NEAR:', '')
              .replace('DUPLICATE_PURCHASE:', '')
              .trim() +
            (isDupNear
              ? ' You can cancel and correct the supplier name spelling, or save anyway.'
              : ' Save this purchase anyway?'),
          confirmLabel: 'Save anyway',
          destructive: true,
        })
        if (proceed) {
          await saveInvoice({ allowDuplicate: true })
        }
      } else if (isDupExact || isDupNear) {
        toast({
          title: 'Duplicate purchase blocked',
          description: msg,
          variant: 'destructive',
        })
      } else {
        toast({
          title: 'Save failed',
          description: msg,
          variant: 'destructive',
        })
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  // Keep the ref pointed at the LATEST render's saveInvoice (stale-closure
  // fix for the window Ctrl+Enter listener + Enter-navigation onSubmit).
  useEffect(() => {
    saveInvoiceRef.current = saveInvoice
  })

  const removePurchase = async (id: number, bill: string) => {
    // Non-blocking confirm dialog (replaces window.confirm).
    const ok = await confirm({
      title: `Delete purchase entry ${bill}?`,
      description: 'Stock will be reverted and the entry soft-deleted to the Recycle Bin.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    await PurchaseService.remove(id)
    toast({ title: 'Purchase deleted', description: bill })
  }

  // ---- Purchase Edit Dialog state ----
  // Upgrade 2 — `date` and `gst_percent` are now fully editable alongside
  // qty / rate / MFG / expiry. Every change live-recalculates taxable,
  // CGST, SGST and total (see the dialog footer + saveEdit).
  const [editPurchase, setEditPurchase] = useState<any | null>(null)
  const [editDate, setEditDate] = useState('')
  const [editBagQty, setEditBagQty] = useState(0)
  const [editPcsQty, setEditPcsQty] = useState(0)
  const [editRate, setEditRate] = useState(0)
  const [editGst, setEditGst] = useState(0)
  const [editMfg, setEditMfg] = useState('')
  const [editExpiry, setEditExpiry] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  // Synchronous double-submit lock for the edit dialog (double-click guard).
  const editSavingLockRef = useRef(false)

  const openEdit = (p: any) => {
    setEditPurchase(p)
    setEditDate(normalizeDateKey(p.date) || todayISO())
    setEditBagQty(p.bag_qty)
    setEditPcsQty(p.pcs_qty)
    setEditRate(p.purchase_rate)
    setEditGst(p.gst_percent)
    setEditMfg(p.mfg_date ?? '')
    setEditExpiry(p.expiry_date ?? '')
  }

  // Live recalculation shared by the edit dialog preview + saveEdit().
  // Recomputes totalPcs / per-piece rate / taxable / CGST / SGST / total from
  // the CURRENTLY EDITED qty, rate and GST percent — never trusts stale
  // amounts from the original row. Uses Decimal (ROUND_HALF_UP, 2dp) for
  // all currency math so rate division and GST split are exact.
  const computeEditTotals = () => {
    const prod = (products ?? []).find(
      (p) => String(p.id) === String(editPurchase?.product_id)
    )
    const isLoose = prod?.is_loose === true
    const cf = prod ? Number(prod.conversion_factor) || 1 : 1
    const safeCf = !isLoose && cf > 0 ? cf : 1
    // ---- Integer Gram & Dynamic conversion_factor Qty Math ----
    // Packaged: totalPcs = bagQty × cf + pcsQty (integer Pcs)
    // Loose: totalPcs = pcsQty (in Kg — the base_unit for loose products)
    const totalPcs = isLoose ? editPcsQty : editBagQty * safeCf + editPcsQty
    // ---- Decimal rate division + taxable + GST ----
    const perPiece = safeCf > 0
      ? new Decimal(editRate).div(safeCf).toNumber()
      : editRate
    const taxable = round2(new Decimal(totalPcs).times(perPiece))
    const cgst = round2(new Decimal(taxable).times(editGst / 2).div(100))
    const sgst = round2(new Decimal(taxable).times(editGst / 2).div(100))
    const total = round2(new Decimal(taxable).plus(cgst).plus(sgst))
    return { prod, isLoose, cf: safeCf, totalPcs, taxable, cgst, sgst, total }
  }

  const saveEdit = async (opts?: { allowDuplicate?: boolean }) => {
    if (!editPurchase) return
    // Synchronous double-submit lock — checked before any work.
    if (editSavingLockRef.current) return
    editSavingLockRef.current = true
    setEditSaving(true)
    try {
      // Recalculate from the edited fields — rate, qty, GST and the newly
      // editable date all flow into the saved row.
      const { prod, isLoose, totalPcs, taxable, cgst, sgst, total } =
        computeEditTotals()

      await PurchaseService.update(
        editPurchase.id!,
        {
          bill_no: editPurchase.bill_no,
          date: editDate || editPurchase.date,
          supplier_name: editPurchase.supplier_name,
          supplier_gstin: editPurchase.supplier_gstin,
          product_id: editPurchase.product_id,
          product_sku: editPurchase.product_sku,
          product_name: editPurchase.product_name,
          hsn_code: editPurchase.hsn_code,
          bag_qty: isLoose ? 0 : editBagQty,
          pcs_qty: editPcsQty,
          total_pcs: totalPcs,
          purchase_rate: editRate,
          gst_percent: editGst,
          taxable_amount: taxable,
          cgst,
          sgst,
          total_amount: total,
          mfg_date: editMfg || undefined,
          expiry_date: editExpiry || undefined,
        },
        // Duplicate override — only set on the operator-confirmed retry.
        { allowDuplicate: opts?.allowDuplicate === true }
      )
      toast({
        title: 'Purchase updated',
        description: `${editPurchase.bill_no} — stock & totals adjusted${
          prod && editRate !== getPurchaseRatePerOuterUnit(prod)
            ? ' · product master rate updated'
            : ''
        }`,
      })
      setEditPurchase(null)
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      const isDupExact = msg.startsWith('DUPLICATE_PURCHASE:')
      const isDupNear = msg.startsWith('DUPLICATE_PURCHASE_NEAR:')
      if ((isDupExact || isDupNear) && opts?.allowDuplicate !== true) {
        // Row-edit duplicate — same supplier + date + product + qty + amount as
        // another row, OR a near-miss supplier spelling on the same bill.
        // Operator must explicitly confirm saving anyway.
        editSavingLockRef.current = false
        const proceed = await confirm({
          title: isDupNear
            ? 'Similar supplier spelling on an existing bill'
            : 'Possible duplicate purchase',
          description:
            msg
              .replace('DUPLICATE_PURCHASE_NEAR:', '')
              .replace('DUPLICATE_PURCHASE:', '')
              .trim() +
            (isDupNear
              ? ' You can cancel and correct the supplier name spelling, or save anyway.'
              : ' Save this edit anyway?'),
          confirmLabel: 'Save anyway',
          destructive: true,
        })
        if (proceed) {
          await saveEdit({ allowDuplicate: true })
        }
      } else if (isDupExact || isDupNear) {
        toast({
          title: 'Duplicate purchase blocked',
          description: msg,
          variant: 'destructive',
        })
      } else {
        toast({
          title: 'Update failed',
          description: msg,
          variant: 'destructive',
        })
      }
    } finally {
      editSavingLockRef.current = false
      setEditSaving(false)
    }
  }

  // ---- Upgrade 4 — Purchase log filters ----
  // Month dropdown + From/To date range + free-text search, all combinable.
  // All comparisons run on NORMALIZED dates (YYYY-M-D → YYYY-MM-DD) so legacy
  // unpadded rows filter correctly.
  const [monthFilter, setMonthFilter] = useState('all')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [purchaseSearch, setPurchaseSearch] = useState('')

  // Distinct months present in the purchase log, newest first.
  // Derived from normalized dates so "2026-11-5" and "2026-11-05" collapse
  // into the same "2026-11" bucket.
  const purchaseMonths = useMemo(() => {
    const set = new Set<string>()
    for (const p of purchases ?? []) {
      const key = normalizeDateKey(p.date).slice(0, 7) // "YYYY-MM"
      if (key) set.add(key)
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a)) // newest first
  }, [purchases])

  // Human label for a "YYYY-MM" key, e.g. "2026-11" → "November 2026".
  const monthLabel = (key: string) => {
    const [y, m] = key.split('-')
    const d = new Date(Number(y), Number(m) - 1, 1)
    return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  }

  // The filtered + strictly date-sorted purchase list (newest first).
  // Month, date-range and search filters all apply together.
  const filteredPurchases = useMemo(() => {
    let list = purchases ?? []
    if (monthFilter !== 'all') {
      list = list.filter((p) => normalizeDateKey(p.date).slice(0, 7) === monthFilter)
    }
    if (fromDate) {
      const from = normalizeDateKey(fromDate)
      list = list.filter((p) => normalizeDateKey(p.date) >= from)
    }
    if (toDate) {
      const to = normalizeDateKey(toDate)
      list = list.filter((p) => normalizeDateKey(p.date) <= to)
    }
    const q = purchaseSearch.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (p) =>
          p.bill_no.toLowerCase().includes(q) ||
          p.supplier_name.toLowerCase().includes(q) ||
          p.product_name.toLowerCase().includes(q) ||
          p.product_sku.toLowerCase().includes(q)
      )
    }
    return sortByDateDesc(list)
  }, [purchases, monthFilter, fromDate, toDate, purchaseSearch])

  // Summary totals for the FILTERED rows — shown above the purchase log so
  // the header always reflects exactly what the filters selected.
  const purchaseLogTotals = useMemo(() => {
    return filteredPurchases.reduce(
      (acc, p) => {
        acc.entries += 1
        acc.totalPcs += p.total_pcs
        acc.taxable += p.taxable_amount
        acc.cgst += p.cgst
        acc.sgst += p.sgst
        acc.total += p.total_amount
        return acc
      },
      { entries: 0, totalPcs: 0, taxable: 0, cgst: 0, sgst: 0, total: 0 }
    )
  }, [filteredPurchases])

  const hasActivePurchaseFilters =
    monthFilter !== 'all' || !!fromDate || !!toDate || !!purchaseSearch.trim()

  const clearPurchaseFilters = () => {
    setMonthFilter('all')
    setFromDate('')
    setToDate('')
    setPurchaseSearch('')
  }

  return (
    <div className="space-y-4" data-enter-scope onKeyDown={onEnterKeyDown}>
      <PageHeader
        title="Purchase Entry"
        description="Record multi-item vendor invoices (lorry loads). Shared invoice header + per-item cart. Press Enter to move between fields, Ctrl+Enter to save."
        actions={
          <Button onClick={() => setScanOpen(true)}>
            <ScanIcon className="mr-1.5 h-4 w-4" /> Scan Bill / Rate List
          </Button>
        }
      />

      {/* ---------- Master: shared invoice header ---------- */}
      <Card>
        <CardContent className="p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Supplier Invoice No *">
              <Input
                value={billNo}
                onChange={(e) => setBillNo(e.target.value)}

              />
            </Field>
            <Field label="Vendor / Company Name *">
              <Input
                value={supplierName}
                onChange={(e) => setSupplierName(e.target.value)}

              />
            </Field>
            <Field label="Supplier GSTIN">
              <Input
                value={supplierGstin}
                onChange={(e) => setSupplierGstin(e.target.value)}

                className="font-mono text-xs"
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      {/* ---------- Product cart: add + table ---------- */}
      <Card>
        <CardContent className="space-y-3 p-4">
          {/* Add product to cart */}
          <Field label="Add Product to Cart">
            <Combobox<Product>
              items={products ?? []}
              value=""
              onValueChange={(v) => {
                if (v) addProductToCart(v)
              }}
              getItemValue={(p) => String(p.id)}
              getItemLabel={(p) =>
                `${p.sku} · ${p.name} — Buy ${formatINR(getPurchaseRatePerOuterUnit(p))}/${p.is_loose ? p.base_unit : p.outer_unit}`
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
                      {p.sku} · Stock {formatNumber(p.opening_stock_pcs, 0)} {p.base_unit}
                      {p.is_loose ? ' · Loose' : ''}
                    </div>
                  </div>
                  <div className="shrink-0 text-right text-[11px]">
                    <div className="font-semibold text-blue-700">
                      Buy {formatINR(getPurchaseRatePerOuterUnit(p))}/{p.is_loose ? p.base_unit : p.outer_unit}
                    </div>
                  </div>
                </div>
              )}
            />
          </Field>

          {/* Cart table */}
          {cart.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              <Receipt className="mx-auto mb-2 h-8 w-8 opacity-40" />
              Cart is empty. Add products above to start recording this invoice.
            </div>
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Product</TableHead>
                    {/* Packaged: Bag Qty + Extra Pcs. Loose: single Qty column. */}
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead>MFG</TableHead>
                    <TableHead>Expiry</TableHead>
                    <TableHead className="text-right">Rate</TableHead>
                    <TableHead className="text-right">GST%</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {computedItems.map((item, idx) => {
                    const line = cart[idx]
                    const p = line.product
                    const cf = Number(p.conversion_factor) || 1
                    return (
                      <TableRow key={line.uid}>
                        <TableCell>
                          <div className="text-sm font-medium">{item.product_name}</div>
                          <div className="font-mono text-[10px] text-muted-foreground">
                            {item.product_sku} · HSN {item.hsn_code}
                          </div>
                          {p.is_loose && (
                            <span className="mt-0.5 inline-flex items-center gap-1 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                              Loose
                            </span>
                          )}
                        </TableCell>
                        {/* Qty cell — adapts to is_loose */}
                        <TableCell className="text-right">
                          {p.is_loose ? (
                            // Loose: single qty input (Kg or Gm)
                            <div className="flex items-center justify-end gap-1">
                              <Input
                                type="number"
                                min={0}
                                step="0.001"
                                value={line.pcsQty}
                                onChange={(e) => updatePcsQty(line.uid, Number(e.target.value))}
                                className="h-8 w-20 text-right text-xs"
                              />
                              <span className="text-xs text-muted-foreground">{p.base_unit}</span>
                            </div>
                          ) : (
                            // Packaged: Bag Qty + Extra Pcs stacked
                            <div className="flex flex-col items-end gap-1">
                              <div className="flex items-center gap-1">
                                <Input
                                  type="number"
                                  min={0}
                                  value={line.bagQty}
                                  onChange={(e) => updateBagQty(line.uid, Number(e.target.value))}
                                  className="h-7 w-16 text-right text-xs"
                                />
                                <span className="text-[10px] text-muted-foreground">{p.outer_unit}</span>
                              </div>
                              <div className="flex items-center gap-1">
                                <Input
                                  type="number"
                                  min={0}
                                  value={line.pcsQty}
                                  onChange={(e) => updatePcsQty(line.uid, Number(e.target.value))}
                                  className="h-7 w-16 text-right text-xs"
                                />
                                <span className="text-[10px] text-muted-foreground">{p.base_unit}</span>
                              </div>
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <Input
                            type="date"
                            value={line.mfgDate}
                            onChange={(e) => updateMfg(line.uid, e.target.value)}
                            className="h-8 w-36 text-xs"
                          />
                        </TableCell>
                        <TableCell>
                          <Input
                            type="date"
                            value={line.expiryDate}
                            onChange={(e) => updateExpiry(line.uid, e.target.value)}
                            className="h-8 w-36 text-xs"
                          />
                        </TableCell>
                        {/* Editable purchase rate (per outer unit or per Kg) */}
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Input
                              type="number"
                              min={0}
                              step="0.01"
                              value={line.purchaseRate}
                              onChange={(e) => updateRate(line.uid, Number(e.target.value))}
                              className="h-8 w-24 text-right text-xs"
                            />
                            <span className="text-[10px] text-muted-foreground">
                              /{p.is_loose ? p.base_unit : p.outer_unit}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Input
                              type="number"
                              min={0}
                              step="0.5"
                              value={line.gstPercent}
                              onChange={(e) => updateGst(line.uid, Number(e.target.value))}
                              className="h-8 w-16 text-right text-xs"
                            />
                            <span className="text-[10px] text-muted-foreground">%</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          {formatINR(item.taxable_amount)}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          {item.cgst > 0 ? formatINR(item.cgst) : '—'}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          {item.sgst > 0 ? formatINR(item.sgst) : '—'}
                        </TableCell>
                        <TableCell className="text-right text-xs font-semibold">
                          {formatINR(item.total_amount)}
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

          {/* Footer: grand totals + save button */}
          {cart.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/30 p-3">
              <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4 lg:grid-cols-6">
                <Mini label="Items" value={String(totals.items)} />
                <Mini label="Total Qty" value={formatNumber(totals.totalPcs, 2)} />
                <Mini label="Taxable" value={formatINR(totals.taxable)} />
                <Mini label="CGST" value={formatINR(totals.cgst)} />
                <Mini label="SGST" value={formatINR(totals.sgst)} />
                <Mini label="Grand Total" value={formatINR(totals.total)} bold />
              </div>
              <div className="flex gap-2">
                <Button variant="outline" onClick={resetForm}>
                  <RotateCcw className="mr-1 h-4 w-4" /> Reset
                </Button>
                <Button onClick={() => void saveInvoice()} size="lg" disabled={saving}>
                  {saving ? (
                    <>
                      <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
                      Saving…
                    </>
                  ) : (
                    <>
                      <Save className="mr-2 h-4 w-4" /> Save Purchase Invoice
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}

          {/* FEFO hint */}
          {cart.length > 0 && cart.some((l) => !l.mfgDate || !l.expiryDate) && (
            <div className="flex items-start gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <strong>Inventory FEFO tip:</strong> MFG &amp; Expiry dates
                power the Inventory module&apos;s shelf-life tracking
                (Near-Expiry / Expired filter tabs + days-remaining badges).
                Please fill them in when the supplier invoice has them.
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ---------- Purchase log (filterable + strictly date-sorted) ---------- */}
      <Card>
        <CardContent className="p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold">Recent Purchases</h3>
            <span className="text-xs text-muted-foreground">
              {filteredPurchases.length} of {purchases?.length ?? 0} entries
            </span>
          </div>

          {/* ---- Upgrade 4 — filter toolbar (month + date range + search) ---- */}
          <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-12">
            {/* Month filter — auto-populated from existing purchase dates,
                newest month first */}
            <div className="lg:col-span-3">
              <Label className="mb-1 block text-xs font-medium">Month</Label>
              <Select value={monthFilter} onValueChange={setMonthFilter}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Months</SelectItem>
                  {purchaseMonths.map((m) => (
                    <SelectItem key={m} value={m}>
                      {monthLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {/* From Date */}
            <div className="lg:col-span-2">
              <Label className="mb-1 block text-xs font-medium">From Date</Label>
              <Input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
            {/* To Date */}
            <div className="lg:col-span-2">
              <Label className="mb-1 block text-xs font-medium">To Date</Label>
              <Input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
            {/* Quick search — invoice no / supplier / product */}
            <div className="lg:col-span-4">
              <Label className="mb-1 block text-xs font-medium">Search</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={purchaseSearch}
                  onChange={(e) => setPurchaseSearch(e.target.value)}
                  placeholder="Invoice no / supplier / product..."
                  className="h-9 pl-8 text-xs"
                />
              </div>
            </div>
            {/* Clear — resets month + date range + search in one click */}
            <div className="flex items-end lg:col-span-1">
              <Button
                variant="outline"
                size="sm"
                className="h-9 w-full px-2"
                onClick={clearPurchaseFilters}
                disabled={!hasActivePurchaseFilters}
                title="Clear month, date range and search filters"
              >
                <CalendarX className="h-4 w-4" />
                <span className="ml-1 hidden xl:inline">Clear</span>
              </Button>
            </div>
          </div>

          {/* ---- Summary totals — reflect the FILTERED rows ---- */}
          <div className="mb-3 grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/30 p-2.5 sm:grid-cols-3 lg:grid-cols-6">
            <Mini label="Entries" value={String(purchaseLogTotals.entries)} />
            <Mini label="Total Qty" value={formatNumber(purchaseLogTotals.totalPcs, 2)} />
            <Mini label="Taxable" value={formatINR(purchaseLogTotals.taxable)} />
            <Mini label="CGST" value={formatINR(purchaseLogTotals.cgst)} />
            <Mini label="SGST" value={formatINR(purchaseLogTotals.sgst)} />
            <Mini label="Grand Total" value={formatINR(purchaseLogTotals.total)} bold />
          </div>

          {purchases === undefined ? (
            <TableSkeleton rows={6} cols={8} />
          ) : filteredPurchases.length === 0 ? (
            <SmartEmptyState
              totalUnfilteredCount={(purchases ?? []).length}
              filteredCount={0}
              isLoading={purchases === undefined}
              icon={<Truck className="h-6 w-6" />}
              entityName="purchases"
              onReset={() => { setMonthFilter('all'); setPurchaseSearch(''); setFromDate(''); setToDate('') }}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Invoice</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Rate</TableHead>
                    <TableHead className="text-right">GST%</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredPurchases.slice(0, 200).map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="text-xs">{formatDate(p.date)}</TableCell>
                      <TableCell className="font-mono text-xs">{p.bill_no}</TableCell>
                      <TableCell className="text-xs">{p.supplier_name}</TableCell>
                      <TableCell className="text-xs">
                        <div className="font-medium">{p.product_name}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {p.product_sku}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {p.bag_qty > 0 ? `${p.bag_qty} × ${p.pcs_qty}` : formatNumber(p.total_pcs, 2)}
                        <div className="text-[10px] text-muted-foreground">
                          {formatNumber(p.total_pcs, p.bag_qty > 0 ? 0 : 2)} {p.bag_qty > 0 ? 'Pcs' : 'units'}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs font-medium">
                        {formatINR(p.purchase_rate)}
                      </TableCell>
                      <TableCell className="text-right text-xs">{p.gst_percent}%</TableCell>
                      <TableCell className="text-right text-xs">
                        {formatINR(p.taxable_amount)}
                      </TableCell>
                      <TableCell className="text-right text-xs font-semibold">
                        {formatINR(p.total_amount)}
                      </TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => openEdit(p)}
                            title="Edit"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive"
                            onClick={() => removePurchase(p.id!, p.bill_no)}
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

          {/* Strict date-sort hint */}
          <p className="mt-2 text-[10px] text-muted-foreground">
            Entries are sorted strictly by invoice date (newest first) — backdated
            entries appear at their exact date position.
          </p>
        </CardContent>
      </Card>

      {/* ---- Purchase Edit Dialog ---- */}
      {editPurchase && (
        <div className="no-print fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-lg bg-card p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold">Edit Purchase</h3>
                <p className="text-xs text-muted-foreground">
                  {editPurchase.bill_no} · {editPurchase.product_name}
                </p>
              </div>
              <Button variant="ghost" size="icon" onClick={() => setEditPurchase(null)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {(() => {
                // Live recalculation from the edited fields (Upgrade 2) —
                // taxable / CGST / SGST / total update as the user types.
                const { prod, isLoose, totalPcs, taxable, cgst, sgst, total } =
                  computeEditTotals()
                return (
                  <>
                    {/* Upgrade 2 — the business date is now editable. After
                        saving, the row automatically moves to its correct
                        date-wise position in the log above. */}
                    <Field label="Invoice Date">
                      <Input
                        type="date"
                        value={editDate}
                        onChange={(e) => setEditDate(e.target.value)}
                      />
                    </Field>
                    {isLoose ? (
                      <Field label={`Qty (${prod?.base_unit ?? 'Kg'})`}>
                        <Input
                          type="number"
                          min={0}
                          step="0.001"
                          value={editPcsQty}
                          onChange={(e) => setEditPcsQty(Number(e.target.value))}
                        />
                      </Field>
                    ) : (
                      <Field label={`Bag Qty (1 Bag = ${prod?.conversion_factor ?? 1} Pcs)`}>
                        <Input
                          type="number"
                          min={0}
                          value={editBagQty}
                          onChange={(e) => setEditBagQty(Number(e.target.value))}
                        />
                      </Field>
                    )}
                    {!isLoose && (
                      <Field label="Extra Pcs">
                        <Input
                          type="number"
                          min={0}
                          value={editPcsQty}
                          onChange={(e) => setEditPcsQty(Number(e.target.value))}
                        />
                      </Field>
                    )}
                    <Field label={`Purchase Rate (per ${isLoose ? prod?.base_unit : prod?.outer_unit})`}>
                      <Input
                        type="number"
                        min={0}
                        step="0.01"
                        value={editRate}
                        onChange={(e) => setEditRate(Number(e.target.value))}
                      />
                    </Field>
                    {/* Upgrade 2 — GST% editable; CGST/SGST recalc live */}
                    <Field label="GST %">
                      <Input
                        type="number"
                        min={0}
                        step="0.5"
                        value={editGst}
                        onChange={(e) => setEditGst(Number(e.target.value))}
                      />
                    </Field>
                    <Field label="MFG Date">
                      <Input
                        type="date"
                        value={editMfg}
                        onChange={(e) => setEditMfg(e.target.value)}
                      />
                    </Field>
                    <Field label="Expiry Date">
                      <Input
                        type="date"
                        value={editExpiry}
                        onChange={(e) => setEditExpiry(e.target.value)}
                      />
                    </Field>
                    <div className="col-span-2 rounded-md border border-border bg-muted/30 p-2 text-xs">
                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                        <div>
                          <div className="text-[10px] text-muted-foreground">Total Pcs</div>
                          <div className="font-semibold">{formatNumber(totalPcs, isLoose ? 2 : 0)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-muted-foreground">Taxable</div>
                          <div className="font-semibold">{formatINR(taxable)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-muted-foreground">CGST</div>
                          <div className="font-semibold">{cgst > 0 ? formatINR(cgst) : '—'}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-muted-foreground">SGST</div>
                          <div className="font-semibold">{sgst > 0 ? formatINR(sgst) : '—'}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-muted-foreground">Total</div>
                          <div className="font-semibold text-primary">{formatINR(total)}</div>
                        </div>
                      </div>
                    </div>
                  </>
                )
              })()}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditPurchase(null)}>
                Cancel
              </Button>
              <Button onClick={() => void saveEdit()} disabled={editSaving}>
                {editSaving ? (
                  <div className="mr-1 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
                ) : (
                  <Save className="mr-1 h-4 w-4" />
                )}
                Save Changes
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Scan Bill / Rate List Modal ---- */}
      <Dialog open={scanOpen} onOpenChange={(o) => { if (!o) closeScanModal() }}>
        <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ScanIcon className="h-5 w-5" /> Scan Bill / Rate List
            </DialogTitle>
          </DialogHeader>

          {/* ---- Scan controls ---- */}
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/30 p-3">
            {/* Mode toggle */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">Mode:</span>
              <Select value={scanMode} onValueChange={(v) => setScanMode(v as 'auto' | 'offline')}>
                <SelectTrigger className="h-8 w-44 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Auto (Vision AI → Offline)</SelectItem>
                  <SelectItem value="offline">Offline Fast Scan</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* File upload (hidden input + trigger buttons) */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) handleScanFile(file)
                e.target.value = '' // reset so same file can be re-selected
              }}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={scanning || webcamActive}
            >
              {scanning ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Camera className="mr-1 h-4 w-4" />
              )}
              {scanning ? 'Scanning…' : 'Capture / Upload Image'}
            </Button>

            {/* Live Webcam button */}
            {!webcamActive ? (
              <Button
                variant="outline"
                size="sm"
                onClick={startWebcam}
                disabled={scanning}
                title="Open live camera feed to capture a snapshot"
              >
                <Video className="mr-1 h-4 w-4" /> Live Webcam
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={stopWebcam}
                title="Stop the camera feed"
              >
                <VideoOff className="mr-1 h-4 w-4" /> Stop Webcam
              </Button>
            )}

            {/* ---- Live webcam preview + capture ---- */}
            {webcamActive && (
              <div className="mt-2 w-full rounded-md border border-border bg-black p-2">
                <video
                  ref={webcamVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className="mx-auto max-h-64 w-full rounded"
                />
                <div className="mt-2 flex justify-center">
                  <Button
                    size="sm"
                    onClick={captureSnapshot}
                    disabled={scanning}
                  >
                    {scanning ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <Camera className="mr-1 h-4 w-4" />
                    )}
                    {scanning ? 'Scanning…' : 'Capture Snapshot'}
                  </Button>
                </div>
              </div>
            )}

            {/* Hidden canvas for snapshot capture */}
            <canvas ref={webcamCanvasRef} className="hidden" />

            {/* Quick stats */}
            {scanLines.length > 0 && (
              <div className="ml-auto flex items-center gap-3 text-xs">
                <span className="text-muted-foreground">
                  Matched:{' '}
                  <strong className="text-emerald-600">
                    {scanLines.filter((l) => !l.match.isNew).length}
                  </strong>
                </span>
                <span className="text-muted-foreground">
                  New:{' '}
                  <strong className="text-amber-600">
                    {scanLines.filter((l) => l.match.isNew).length}
                  </strong>
                </span>
              </div>
            )}
          </div>

          {/* ---- Offline fallback banner ---- */}
          {offlineFallback && (
            <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <strong>Offline OCR mode used</strong> — for 11-column wholesale bills like
                METRO Cash &amp; Carry, add <code className="rounded bg-amber-100 px-1 font-mono">GEMINI_API_KEY</code> in{' '}
                <code className="rounded bg-amber-100 px-1 font-mono">.env.local</code> / Vercel
                for 99% AI accuracy. Offline Tesseract works best on simple rate lists and
                high-contrast printed bills.
              </div>
            </div>
          )}

          {/* ---- Editable preview table ---- */}
          {scanLines.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
              {scanning ? (
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  <span>Running OCR… this may take 5–15 seconds.</span>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <ScanIcon className="h-8 w-8 opacity-40" />
                  <span>Scan a vendor invoice or rate-list photo to auto-extract line items.</span>
                  <span className="text-xs">Supported: JPG, PNG, WEBP. Camera capture works on mobile.</span>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Header fields from scan */}
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <Label className="mb-1 block text-xs">Supplier (from scan)</Label>
                  <Input
                    value={scanHeader.supplier}
                    onChange={(e) => setScanHeader({ ...scanHeader, supplier: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div>
                  <Label className="mb-1 block text-xs">Invoice No (from scan)</Label>
                  <Input
                    value={scanHeader.invoiceNo}
                    onChange={(e) => setScanHeader({ ...scanHeader, invoiceNo: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div>
                  <Label className="mb-1 block text-xs">Date (from scan)</Label>
                  <Input
                    type="date"
                    value={scanHeader.date}
                    onChange={(e) => setScanHeader({ ...scanHeader, date: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
              </div>

              <div className="scrollbar-thin max-h-[50vh] overflow-auto rounded-md border border-border">
                <Table>
                  <TableHeader className="sticky top-0 bg-card">
                    <TableRow>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Product Name / Match</TableHead>
                      <TableHead className="text-right text-xs">Qty</TableHead>
                      <TableHead className="text-right text-xs">Rate</TableHead>
                      <TableHead className="text-right text-xs">GST%</TableHead>
                      <TableHead className="text-xs">New: Company / Unit / CF / Sell</TableHead>
                      <TableHead></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {scanLines.map((line) => (
                      <TableRow key={line.uid} className={line.match.isNew ? 'bg-amber-50/40' : ''}>
                        {/* Status badge */}
                        <TableCell>
                          {line.match.isNew ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                              <PlusCircle className="h-3 w-3" /> NEW
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                              <CheckCircle2 className="h-3 w-3" /> MATCHED
                            </span>
                          )}
                        </TableCell>

                        {/* Product name / match selector */}
                        <TableCell>
                          <Input
                            value={line.raw_name}
                            onChange={(e) => updateScanLine(line.uid, { raw_name: e.target.value })}
                            className="mb-1 h-7 text-xs"
                            placeholder="Product name"
                          />
                          {/* Article code / HSN display */}
                          {(line.article_code || line.hsn_code) && (
                            <div className="mb-1 font-mono text-[10px] text-muted-foreground">
                              {line.article_code && <span>EAN: {line.article_code}</span>}
                              {line.article_code && line.hsn_code && <span> · </span>}
                              {line.hsn_code && <span>HSN: {line.hsn_code}</span>}
                              {line.purchase_rate > 0 && (
                                <span> · Rate/Unit: {formatINR(line.purchase_rate)}</span>
                              )}
                            </div>
                          )}
                          {/* Match override dropdown */}
                          <Select
                            value={line.match.product ? String(line.match.product.id) : ''}
                            onValueChange={(v) => overrideScanMatch(line.uid, v)}
                          >
                            <SelectTrigger className="h-7 text-[10px]">
                              <SelectValue placeholder="Override match…" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="">— New Product —</SelectItem>
                              {(products ?? []).map((p) => (
                                <SelectItem key={p.id} value={String(p.id)}>
                                  {p.sku} · {p.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </TableCell>

                        {/* Qty */}
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            min={0}
                            value={line.quantity}
                            onChange={(e) => updateScanLine(line.uid, { quantity: Number(e.target.value) })}
                            className="h-7 w-16 text-right text-xs"
                          />
                        </TableCell>

                        {/* Rate */}
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            step="0.01"
                            min={0}
                            value={line.purchase_rate}
                            onChange={(e) => updateScanLine(line.uid, { purchase_rate: Number(e.target.value) })}
                            className="h-7 w-20 text-right text-xs"
                          />
                        </TableCell>

                        {/* GST */}
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            min={0}
                            value={line.gst_percent}
                            onChange={(e) => updateScanLine(line.uid, { gst_percent: Number(e.target.value) })}
                            className="h-7 w-14 text-right text-xs"
                          />
                        </TableCell>

                        {/* New product fields (only visible for NEW items) */}
                        <TableCell>
                          {line.match.isNew && (
                            <div className="flex items-center gap-1">
                              <Input
                                value={line.newCompanyName}
                                onChange={(e) => updateScanLine(line.uid, { newCompanyName: e.target.value })}
                                className="h-7 w-20 text-[10px]"
                                placeholder="Company"
                              />
                              <Input
                                value={line.newOuterUnit}
                                onChange={(e) => updateScanLine(line.uid, { newOuterUnit: e.target.value })}
                                className="h-7 w-14 text-[10px]"
                                placeholder="Unit"
                              />
                              <Input
                                type="number"
                                min={1}
                                value={line.newConversionFactor}
                                onChange={(e) => updateScanLine(line.uid, { newConversionFactor: Number(e.target.value) })}
                                className="h-7 w-12 text-[10px]"
                                placeholder="CF"
                              />
                              <Input
                                type="number"
                                step="0.01"
                                min={0}
                                value={line.newSellingRate}
                                onChange={(e) => updateScanLine(line.uid, { newSellingRate: Number(e.target.value) })}
                                className="h-7 w-16 text-[10px]"
                                placeholder="Sell"
                              />
                            </div>
                          )}
                        </TableCell>

                        {/* Delete */}
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive"
                            onClick={() => removeScanLine(line.uid)}
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Add blank line + confirm */}
              <div className="flex items-center justify-between gap-2 pt-2">
                <Button variant="outline" size="sm" onClick={addBlankScanLine}>
                  <Plus className="mr-1 h-3.5 w-3.5" /> Add Line
                </Button>
                <div className="flex gap-2">
                  <Button variant="outline" onClick={closeScanModal}>
                    Cancel
                  </Button>
                  <Button onClick={confirmAndLoad} disabled={confirming || scanLines.length === 0}>
                    {confirming ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="mr-1 h-4 w-4" />
                    )}
                    {confirming ? 'Creating products…' : 'Confirm & Load into Purchase'}
                  </Button>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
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

function Mini({
  label,
  value,
  bold,
}: {
  label: string
  value: string
  bold?: boolean
}) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className={bold ? 'text-sm font-bold text-primary' : 'text-sm font-medium'}>
        {value}
      </div>
    </div>
  )
}
