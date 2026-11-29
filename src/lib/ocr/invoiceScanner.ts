// ============================================================================
// invoiceScanner.ts — Client-side Offline OCR + Smart Product Matcher
// ----------------------------------------------------------------------------
// Provides:
//   1. scanImageOnline(file) — calls /api/ocr Vision AI route (online)
//   2. scanImageOffline(file) — canvas pre-processor + tesseract.js + rule parser
//   3. matchProduct(rawName, hsnCode, articleCode, products) — 3-tier product matcher
//   4. Types: ScanLine, ScanResult, MatchResult
//
// The scanner produces ScanLine[] which the PurchaseEntry's ScanBillModal
// renders as an editable preview table. On "Confirm & Load into Purchase",
// new products are created via ProductService.create() and matched products
// are loaded into the existing PurchaseEntry cart.
// ============================================================================

import type { Product } from '@/lib/db/dexie'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export interface ScanLineItem {
  article_code: string
  raw_name: string
  hsn_code: string
  quantity: number
  unit: string
  purchase_rate: number
  mrp: number
  gst_percent: number
}

export interface ScanResult {
  supplier_name: string
  invoice_no: string
  invoice_date: string
  items: ScanLineItem[]
  /** Set by scanImageOnline when the server reports no API key configured. */
  noApiKey?: boolean
  /** Which provider was used: 'gemini' | 'z-ai' | 'offline' */
  provider?: string
}

export interface MatchResult {
  product: Product | null
  isNew: boolean
  confidence: 'high' | 'medium' | 'low'
}

/** A scan line after product matching + editable fields for the preview table. */
export interface ScanLine extends ScanLineItem {
  uid: string
  match: MatchResult
  // Editable fields for NEW products (only used when match.isNew = true)
  newCompanyName: string
  newOuterUnit: string
  newConversionFactor: number
  newSellingRate: number
}

// ----------------------------------------------------------------------------
// Online OCR: calls /api/ocr Vision AI route
// ----------------------------------------------------------------------------

export async function scanImageOnline(
  file: File | string
): Promise<ScanResult> {
  const base64 = await fileToBase64(file)
  const res = await fetch('/api/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: base64 }),
  })
  const json = await res.json()
  if (!json.ok) {
    const err = new Error(json.message || json.error || 'Vision AI OCR failed')
    // Attach noApiKey flag so the caller can show the banner
    ;(err as any).noApiKey = json.noApiKey === true
    throw err
  }
  return {
    ...(json.data as ScanResult),
    provider: json.provider,
  }
}

// ----------------------------------------------------------------------------
// Offline OCR: canvas pre-processor + tesseract.js + rule parser
// ----------------------------------------------------------------------------

export async function scanImageOffline(
  file: File | string
): Promise<ScanResult> {
  // ---- Pre-process image: upscale, grayscale, contrast boost ----
  const processedBase64 = await preprocessImage(file)

  // ---- Run Tesseract OCR ----
  const Tesseract = await import('tesseract.js')
  const {
    data: { text },
  } = await Tesseract.recognize(processedBase64, 'eng', {
    logger: () => {}, // silence progress logs
  })

  return { ...parseInvoiceText(text), provider: 'offline' }
}

// ----------------------------------------------------------------------------
// Image pre-processor: upscale + grayscale + contrast boost via canvas
// ----------------------------------------------------------------------------

/**
 * Pre-process an image for better Tesseract OCR accuracy on dot-matrix/laser
 * wholesale bills. Upscales small images to max 2200px, converts to grayscale,
 * and applies histogram-stretch contrast enhancement.
 *
 * Returns a base64 PNG data URL.
 */
async function preprocessImage(file: File | string): Promise<string> {
  const base64 = await fileToBase64(file)
  const img = await loadImage(base64)

  // Target max dimension 2200px — upscale if smaller, never downscale below original
  const maxDim = 2200
  let { width, height } = img
  if (width < maxDim && height < maxDim) {
    const scale = Math.min(maxDim / width, maxDim / height)
    width = Math.round(width * scale)
    height = Math.round(height * scale)
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return base64 // fallback to original if canvas unavailable

  // Draw scaled image
  ctx.drawImage(img, 0, 0, width, height)

  // ---- Grayscale + contrast boost (histogram stretch) ----
  const imageData = ctx.getImageData(0, 0, width, height)
  const data = imageData.data

  // Find min/max luminance for histogram stretch
  let min = 255
  let max = 0
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
    if (gray < min) min = gray
    if (gray > max) max = gray
  }

  // Stretch contrast: map [min, max] → [0, 255]
  const range = max - min || 1
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
    const stretched = Math.round(((gray - min) / range) * 255)
    data[i] = stretched
    data[i + 1] = stretched
    data[i + 2] = stretched
    // alpha unchanged
  }

  ctx.putImageData(imageData, 0, 0)
  return canvas.toDataURL('image/png')
}

/** Load an image from a base64 data URL or File. */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}

// ----------------------------------------------------------------------------
// Rule parser: extracts structured line items from raw OCR text
// ----------------------------------------------------------------------------

/**
 * Parse raw OCR text from a GST invoice / rate list into structured items.
 *
 * Handles:
 *   - METRO Cash & Carry 11-column wholesale invoices
 *   - Pipe-separated: "Parle-G | 1905 | 200 Pcs | ₹240.00 | ₹48,000"
 *   - Tab/multi-space separated: "Parle-G  1905  200  240.00  48000"
 *   - Rate list: "Parle-G Glucose Biscuit 200g  HSN 1905  Rate 240  MRP 3.50"
 */
export function parseInvoiceText(rawText: string): ScanResult {
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)

  let supplier_name = ''
  let invoice_no = ''
  let invoice_date = ''
  const items: ScanLineItem[] = []

  for (const line of lines) {
    // ---- Extract header fields ----
    const supplierMatch =
      line.match(/(?:supplier|vendor|from|party|metro)\s*[:\-]?\s*(.+)/i)
    if (supplierMatch && !supplier_name && !isLineItem(line)) {
      supplier_name = supplierMatch[1].trim()
      continue
    }
    const invoiceMatch =
      line.match(/(?:invoice|bill)\s*(?:no|number)?\s*[:\-]?\s*([A-Z0-9\-\/]+)/i)
    if (invoiceMatch && !invoice_no) {
      invoice_no = invoiceMatch[1].trim()
      continue
    }
    const dateMatch = line.match(
      /(?:date|dt)\s*[:\-]?\s*(\d{1,2}[-\/.]\d{1,2}[-\/.]\d{2,4}|\d{4}-\d{2}-\d{2})/i
    )
    if (dateMatch && !invoice_date) {
      invoice_date = normalizeDate(dateMatch[1].trim())
      continue
    }

    // ---- Extract line items ----
    // Skip lines that are clearly headers, totals, or noise
    if (
      /^(?:description|item|product|article|sl\.?\s*no|s\.no|total|grand|sub\s*total|amount|cgst|sgst|igst|hsn|net|disc|tax|pack|qty|ean)/i.test(
        line
      )
    ) {
      continue
    }
    // Skip lines with no digits (no quantity/rate)
    if (!/\d/.test(line)) continue

    const item = parseLineItem(line)
    if (item && item.raw_name.length > 2) {
      items.push(item)
    }
  }

  return { supplier_name, invoice_no, invoice_date, items }
}

/** Quick check: does this line look like a data row (has multiple numeric tokens)? */
function isLineItem(line: string): boolean {
  const numericTokens = line.split(/\s+/).filter((t) => /\d/.test(t))
  return numericTokens.length >= 3
}

/**
 * Parse a single table line into a ScanLineItem.
 * Tries METRO 11-column format first, then pipe-split, then multi-space, then fallback.
 */
function parseLineItem(line: string): ScanLineItem | null {
  // ---- Try METRO 11-column format ----
  const metroItem = parseMetroLine(line)
  if (metroItem) return metroItem

  // ---- Try pipe-separated ----
  if (line.includes('|')) {
    const cols = line.split('|').map((c) => c.trim()).filter(Boolean)
    if (cols.length >= 3) {
      return buildItemFromColumns(cols)
    }
  }

  // ---- Try multi-space separated (2+ spaces or tabs) ----
  const cols = line.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean)
  if (cols.length >= 3) {
    return buildItemFromColumns(cols)
  }

  // ---- Fallback: try to extract name + numbers from a single run ----
  const singleLineMatch = line.match(
    /^(.+?)\s+(\d{4,8})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*(?:₹?(\d+(?:\.\d+)?))?/
  )
  if (singleLineMatch) {
    return {
      article_code: '',
      raw_name: singleLineMatch[1].trim(),
      hsn_code: singleLineMatch[2],
      quantity: Number(singleLineMatch[3]) || 0,
      unit: '',
      purchase_rate: Number(singleLineMatch[4]) || 0,
      mrp: Number(singleLineMatch[5]) || 0,
      gst_percent: 0,
    }
  }

  return null
}

/**
 * Parse a METRO-style 11-column line.
 * Format: [optional article_code] [Item Name] [HSN] [Qty] [PackSize] [NetAmt] [DiscAmt] [NetDiscAmt] [Tax%] [TaxAmt] [TotalAmt]
 *
 * When 6+ numeric columns are detected, computes:
 *   purchase_rate = NetDiscAmt / Qty (rounded to 2 decimals, excluding GST)
 */
function parseMetroLine(line: string): ScanLineItem | null {
  // Tokenize by 2+ spaces (METRO bills use fixed-width columns → multi-space gaps)
  const tokens = line.split(/\s{2,}|\t+/).map((t) => t.trim()).filter(Boolean)
  if (tokens.length < 5) return null

  // Collect all numeric-like tokens and their positions
  const numericTokens: { value: string; index: number }[] = []
  const textTokens: { value: string; index: number }[] = []

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    const clean = t.replace(/₹|,/g, '').trim()
    // Numeric: integer, decimal, or percentage
    if (/^\d+\.?\d*$/.test(clean) || /^\d+\.?\d*%?$/.test(clean)) {
      numericTokens.push({ value: clean, index: i })
    } else {
      textTokens.push({ value: t, index: i })
    }
  }

  // Need at least 4 numeric tokens for a METRO line (qty + net + tax% + total minimum)
  if (numericTokens.length < 4) return null

  // ---- Extract article_code (first token if it's a 5–13 digit code) ----
  let article_code = ''
  let startIdx = 0
  if (/^\d{5,13}$/.test(tokens[0].replace(/[^0-9]/g, ''))) {
    article_code = tokens[0].replace(/[^0-9]/g, '')
    startIdx = 1
  }

  // ---- Extract HSN (4-8 digit code among text/numeric tokens) ----
  let hsn_code = ''
  for (const t of numericTokens) {
    if (/^\d{4,8}$/.test(t.value) && t.value.length >= 4 && t.value.length <= 8) {
      // Heuristic: HSN is usually after the item name, before the qty
      hsn_code = t.value
      break
    }
  }

  // ---- Extract Tax% (token ending with %) ----
  let gst_percent = 0
  for (const t of numericTokens) {
    const pctMatch = t.value.match(/^(\d{1,2})%$/)
    if (pctMatch) {
      gst_percent = Number(pctMatch[1])
      break
    }
  }

  // ---- Extract Qty (first small integer, typically 1–999) ----
  let quantity = 0
  for (const t of numericTokens) {
    const n = Number(t.value.replace('%', ''))
    if (Number.isInteger(n) && n >= 1 && n <= 9999 && !hsn_code.includes(t.value)) {
      // Skip if this is the HSN
      if (t.value === hsn_code) continue
      quantity = n
      break
    }
  }

  // ---- Extract monetary values (decimals) ----
  const decimals: number[] = []
  for (const t of numericTokens) {
    const clean = t.value.replace('%', '')
    if (/^\d+\.\d{1,2}$/.test(clean)) {
      decimals.push(Number(clean))
    }
  }

  // ---- Extract large integers (could be amounts without decimals) ----
  const largeInts: number[] = []
  for (const t of numericTokens) {
    const clean = t.value.replace('%', '')
    if (/^\d{3,}$/.test(clean) && clean !== hsn_code && clean !== article_code) {
      const n = Number(clean)
      if (n !== quantity) largeInts.push(n)
    }
  }

  // ---- Compute purchase_rate ----
  // METRO layout: Net Disc Amount is typically the 3rd decimal from the right
  // (Net Amount, Disc Amount, Net Disc Amount, Tax Amount, Total)
  // When we have enough decimals, use: purchase_rate = netDiscAmount / qty
  let purchase_rate = 0
  const allAmounts = [...decimals, ...largeInts].sort((a, b) => a - b)

  if (quantity > 0 && allAmounts.length >= 2) {
    // Heuristic: the net disc amount is usually the 2nd or 3rd largest value
    // (Net Amount > Disc Amount, Net Disc Amount < Net Amount, Total > all)
    // Try the 2nd largest (often Net Disc Amount in METRO format)
    const netDiscAmount = allAmounts[allAmounts.length - 2] || allAmounts[0]
    if (netDiscAmount > 0) {
      purchase_rate = Math.round((netDiscAmount / quantity) * 100) / 100
    }
  }

  // Fallback: if no rate computed, use the smallest decimal as rate
  if (purchase_rate === 0 && decimals.length > 0) {
    purchase_rate = Math.min(...decimals)
  }

  // ---- Build item name from text tokens ----
  const nameTokens = textTokens
    .filter((t) => t.index >= startIdx)
    .map((t) => t.value)
  const raw_name = nameTokens.join(' ').trim()

  if (!raw_name || raw_name.length < 2) return null

  return {
    article_code,
    raw_name,
    hsn_code,
    quantity,
    unit: '',
    purchase_rate,
    mrp: 0,
    gst_percent,
  }
}

/**
 * Build a ScanLineItem from an array of column strings (pipe or multi-space).
 */
function buildItemFromColumns(cols: string[]): ScanLineItem | null {
  let article_code = ''
  let raw_name = ''
  let hsn_code = ''
  let quantity = 0
  let unit = ''
  let purchase_rate = 0
  let mrp = 0
  let gst_percent = 0

  for (const col of cols) {
    const clean = col.replace(/₹/g, '').trim()

    // Article code / EAN (5–13 digits)
    if (/^\d{5,13}$/.test(clean) && !article_code) {
      article_code = clean
      continue
    }

    // HSN code: 4-8 digit number
    if (/^\d{4,8}$/.test(clean) && !hsn_code) {
      hsn_code = clean
      continue
    }

    // GST percent: "5%", "12%", "18%", "28%"
    const gstMatch = clean.match(/^(\d{1,2})%$/)
    if (gstMatch) {
      gst_percent = Number(gstMatch[1])
      continue
    }

    // Unit detection
    if (/^(bag|peti|box|case|tray|pcs|kg|gm)$/i.test(clean)) {
      unit = clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase()
      continue
    }

    // Quantity: integer (possibly with unit suffix)
    const qtyMatch = clean.match(/^(\d+)\s*(pcs|bag|peti|box|case|kg|gm)?$/i)
    if (qtyMatch && !quantity) {
      quantity = Number(qtyMatch[1])
      if (qtyMatch[2] && !unit) {
        unit = qtyMatch[2].charAt(0).toUpperCase() + qtyMatch[2].slice(1).toLowerCase()
      }
      continue
    }

    // Rate: decimal number (cost price per outer unit)
    if (/^\d+\.\d{1,2}$/.test(clean) && !purchase_rate) {
      purchase_rate = Number(clean)
      continue
    }

    // MRP: "MRP 3.50" or "MRP: 3.50"
    const mrpMatch = clean.match(/^mrp[:\s]*(\d+(?:\.\d+)?)$/i)
    if (mrpMatch) {
      mrp = Number(mrpMatch[1])
      continue
    }

    // Large integer → rate if rate not set and qty is set
    if (/^\d+$/.test(clean) && !purchase_rate && quantity > 0) {
      purchase_rate = Number(clean)
      continue
    }

    // Name: first non-numeric column
    if (!raw_name && !/^\d/.test(clean)) {
      raw_name = clean
    }
  }

  if (!raw_name) return null

  return { article_code, raw_name, hsn_code, quantity, unit, purchase_rate, mrp, gst_percent }
}

// ----------------------------------------------------------------------------
// Product Matcher: 3-tier matching against existing db.products
// ----------------------------------------------------------------------------

export function matchProduct(
  rawName: string,
  hsnCode: string,
  articleCode: string,
  products: Product[]
): MatchResult {
  if (products.length === 0) {
    return { product: null, isNew: true, confidence: 'low' }
  }

  const normalizedRaw = normalizeName(rawName)

  // ---- Tier 1: Exact SKU or article_code (EAN/barcode) match ----
  if (articleCode) {
    const eanMatch = products.find(
      (p) => p.sku.toLowerCase().trim() === articleCode.toLowerCase().trim()
    )
    if (eanMatch) {
      return { product: eanMatch, isNew: false, confidence: 'high' }
    }
  }
  const skuMatch = products.find(
    (p) => p.sku.toLowerCase().trim() === normalizedRaw
  )
  if (skuMatch) {
    return { product: skuMatch, isNew: false, confidence: 'high' }
  }

  // ---- Tier 2: HSN + fuzzy name (token overlap / Jaccard) ----
  if (hsnCode) {
    const hsnMatches = products.filter(
      (p) => p.hsn_code?.trim() === hsnCode.trim()
    )
    for (const p of hsnMatches) {
      const similarity = tokenSimilarity(normalizedRaw, normalizeName(p.name))
      if (similarity >= 0.5) {
        return {
          product: p,
          isNew: false,
          confidence: similarity >= 0.7 ? 'high' : 'medium',
        }
      }
    }
  }

  // ---- Tier 3: Name substring match (normalized) ----
  for (const p of products) {
    const normalizedPName = normalizeName(p.name)
    if (
      normalizedPName.includes(normalizedRaw) ||
      normalizedRaw.includes(normalizedPName)
    ) {
      return { product: p, isNew: false, confidence: 'medium' }
    }
  }

  // ---- No match → NEW product ----
  return { product: null, isNew: true, confidence: 'low' }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/** Convert a File or base64 string to a base64 data URL. */
async function fileToBase64(file: File | string): Promise<string> {
  if (typeof file === 'string') return file
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

/** Normalize a product name for matching: lowercase, trim, remove special chars. */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
}

/**
 * Jaccard token similarity between two normalized strings.
 * Returns 0..1 (1 = identical token sets).
 */
function tokenSimilarity(a: string, b: string): number {
  const tokensA = new Set(a.split(' ').filter(Boolean))
  const tokensB = new Set(b.split(' ').filter(Boolean))
  if (tokensA.size === 0 || tokensB.size === 0) return 0
  let intersection = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++
  }
  const union = tokensA.size + tokensB.size - intersection
  return union > 0 ? intersection / union : 0
}

/** Normalize various date formats to YYYY-MM-DD. */
function normalizeDate(dateStr: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr
  const m = dateStr.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})$/)
  if (m) {
    const day = m[1].padStart(2, '0')
    const month = m[2].padStart(2, '0')
    const year = m[3].length === 2 ? `20${m[3]}` : m[3]
    return `${year}-${month}-${day}`
  }
  return dateStr
}

/**
 * Build ScanLine[] from a ScanResult, matching each item against existing products.
 * Called by the ScanBillModal after OCR completes.
 */
export function buildScanLines(
  result: ScanResult,
  products: Product[]
): ScanLine[] {
  return result.items.map((item, idx) => {
    const match = matchProduct(item.raw_name, item.hsn_code, item.article_code, products)
    return {
      ...item,
      uid: `scan-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      match,
      newCompanyName: '',
      newOuterUnit: item.unit || 'Bag',
      newConversionFactor: 1,
      newSellingRate: item.mrp || 0,
    }
  })
}
