// ============================================================================
// POST /api/ocr — Vision AI OCR route for invoice / rate-list scanning
// ----------------------------------------------------------------------------
// Provider priority:
//   1. Google Gemini Vision (gemini-2.5-flash) — when GEMINI_API_KEY is set
//   2. z-ai-web-dev-sdk createVision — secondary provider
//   3. { ok: false, error: 'offline', noApiKey: true } — client falls back to Tesseract
//
// Extracts structured JSON from Indian wholesale tax invoices (METRO Cash &
// Carry style with 11 columns) and standard GST bills.
// ============================================================================

import { NextRequest, NextResponse } from 'next/server'
import sharp from 'sharp'
import ZAI from 'z-ai-web-dev-sdk'
import type {
  VisionMessage,
  VisionMultimodalContentItem,
} from 'z-ai-web-dev-sdk'

export const runtime = 'nodejs'

// ----------------------------------------------------------------------------
// System prompt — Indian wholesale tax invoice extraction (METRO-style)
// ----------------------------------------------------------------------------
const OCR_SYSTEM_PROMPT = `You are an expert OCR assistant specialized in Indian FMCG wholesale tax invoices, particularly METRO Cash & Carry and similar multi-column GST bills.

These invoices typically have 11 columns:
  Article Code (EAN/SKU) | Article Name | HSN Code | Qty | Pack Size | Net Amount | Disc. Amount | Net Disc Amount | Tax % | Tax Amount | Total Amt Inc. GST

Analyze the provided image and extract structured data.

Return ONLY a JSON object (no markdown fences, no explanation) with this exact structure:
{
  "supplier_name": "string or empty",
  "invoice_no": "string or empty",
  "invoice_date": "YYYY-MM-DD or empty",
  "items": [
    {
      "article_code": "EAN/barcode/article code as printed, or empty string",
      "raw_name": "full product name as printed, including weight/pack info (e.g. 100G, 500G, 1KG)",
      "hsn_code": "HSN code or empty string",
      "quantity": number (outer unit count, e.g. 5 for 5 bags/cases),
      "unit": "Bag" | "Peti" | "Box" | "Case" | "Pcs" | "Kg" | "Gm" or empty,
      "purchase_rate": number (cost price per outer unit, EXCLUDING GST),
      "mrp": number or 0,
      "gst_percent": number (e.g. 5, 12, 18, 0)
    }
  ]
}

CRITICAL RULES:
1. Extract EVERY single row visible in the table — even if there are 25–40 rows. Do not skip any.
2. Capture the Article Code / EAN barcode if present (it may be 5–13 digits).
3. When there is NO explicit "Rate" column, compute:
     purchase_rate = Net Disc Amount / Qty
   (rounded to 2 decimal places, EXCLUDING GST). This is the per-unit cost price.
4. gst_percent comes from the "Tax %" column (e.g. 5%, 12%, 18%).
5. quantity is the number of outer units (cases/bags), NOT individual pieces.
6. Preserve weight/pack size info in raw_name (e.g. "100G", "50G", "910G", "1KG", "200ML").
7. Slightly expand/clean abbreviated item names if obvious (e.g. "BSC" → "Biscuit") while preserving the original weight/pack info.
8. If a field is not readable, use empty string for strings and 0 for numbers.
9. Return ONLY the JSON. No markdown fences. No commentary.`

// ----------------------------------------------------------------------------
// POST handler
// ----------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null) as
      | { image?: string }
      | null

    if (!body?.image) {
      return NextResponse.json(
        { ok: false, error: 'missing_image', message: 'No image data provided' },
        { status: 400 }
      )
    }

    // ---- Decode + optimize with sharp ----
    const base64Data = body.image.replace(/^data:image\/\w+;base64,/, '')
    const imageBuffer = Buffer.from(base64Data, 'base64')

    const optimizedImage = await sharp(imageBuffer)
      .resize(2200, 2200, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()

    const optimizedBase64 = `data:image/png;base64,${optimizedImage.toString('base64')}`
    // Raw base64 (no data: prefix) for Gemini inline_data
    const rawBase64 = optimizedImage.toString('base64')

    // ---- Try Provider 1: Google Gemini Vision ----
    const geminiKey = process.env.GEMINI_API_KEY
    if (geminiKey && geminiKey !== 'undefined' && geminiKey.trim() !== '') {
      try {
        const geminiResult = await callGeminiVision(rawBase64, geminiKey)
        if (geminiResult) {
          return NextResponse.json({
            ok: true,
            provider: 'gemini',
            data: geminiResult,
          })
        }
      } catch (e: any) {
        console.warn('[api/ocr] Gemini failed, trying z-ai:', e?.message)
      }
    }

    // ---- Try Provider 2: z-ai-web-dev-sdk createVision ----
    try {
      const zai = await ZAI.create()
      const userContent: VisionMultimodalContentItem[] = [
        {
          type: 'text',
          text: 'Extract all line items from this invoice/rate-list image. Return only the JSON object.',
        },
        {
          type: 'image_url',
          image_url: { url: optimizedBase64 },
        },
      ]
      const messages: VisionMessage[] = [
        { role: 'system', content: OCR_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ]

      const visionResponse = await zai.chat.completions.createVision({
        model: 'glm-4v',
        messages,
      })

      const rawText: string =
        visionResponse?.choices?.[0]?.message?.content ??
        visionResponse?.choices?.[0]?.text ??
        (typeof visionResponse === 'string' ? visionResponse : '')

      if (rawText) {
        const parsed = extractJsonFromText(rawText)
        if (parsed) {
          const normalized = normalizeItems(parsed)
          return NextResponse.json({
            ok: true,
            provider: 'z-ai',
            data: normalized,
          })
        }
      }
    } catch (e: any) {
      console.warn('[api/ocr] z-ai failed:', e?.message)
    }

    // ---- No provider available — return offline fallback ----
    const hasGeminiKey = !!(geminiKey && geminiKey !== 'undefined' && geminiKey.trim() !== '')
    return NextResponse.json(
      {
        ok: false,
        error: 'offline',
        noApiKey: !hasGeminiKey,
        message: hasGeminiKey
          ? 'All Vision AI providers failed. Check network connectivity.'
          : 'No Vision AI API key configured. Add GEMINI_API_KEY to .env.local for AI-powered OCR.',
      },
      { status: 503 }
    )
  } catch (e: any) {
    console.error('[api/ocr] Unhandled error:', e)
    return NextResponse.json(
      { ok: false, error: 'offline', message: e?.message ?? 'Unknown error' },
      { status: 500 }
    )
  }
}

// ----------------------------------------------------------------------------
// Gemini Vision API call (REST, no SDK dependency)
// ----------------------------------------------------------------------------
async function callGeminiVision(
  base64Image: string,
  apiKey: string
): Promise<any | null> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`

  const requestBody = {
    contents: [
      {
        parts: [
          { text: OCR_SYSTEM_PROMPT + '\n\nExtract all line items from this invoice image. Return only the JSON object.' },
          {
            inline_data: {
              mime_type: 'image/png',
              data: base64Image,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 8192,
    },
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  })

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 200)}`)
  }

  const json = await res.json()
  const rawText: string =
    json?.candidates?.[0]?.content?.parts?.[0]?.text ??
    json?.candidates?.[0]?.content?.parts?.find((p: any) => p.text)?.text ??
    ''

  if (!rawText) return null

  const parsed = extractJsonFromText(rawText)
  if (!parsed) return null

  return normalizeItems(parsed)
}

// ----------------------------------------------------------------------------
// Normalize parsed items into a consistent ScanResult shape
// ----------------------------------------------------------------------------
function normalizeItems(parsed: any) {
  const items = Array.isArray(parsed.items) ? parsed.items : []
  const normalizedItems = items.map((item: any, idx: number) => ({
    article_code: String(item?.article_code ?? item?.ean ?? item?.code ?? ''),
    raw_name: String(item?.raw_name ?? item?.name ?? item?.product ?? `Item ${idx + 1}`),
    hsn_code: String(item?.hsn_code ?? item?.hsn ?? ''),
    quantity: Number(item?.quantity ?? item?.qty ?? 0) || 0,
    unit: String(item?.unit ?? '').trim(),
    purchase_rate: Number(item?.purchase_rate ?? item?.rate ?? item?.price ?? 0) || 0,
    mrp: Number(item?.mrp ?? 0) || 0,
    gst_percent: Number(item?.gst_percent ?? item?.gst ?? 0) || 0,
  }))

  return {
    supplier_name: String(parsed.supplier_name ?? parsed.supplier ?? ''),
    invoice_no: String(parsed.invoice_no ?? parsed.invoice ?? parsed.bill_no ?? ''),
    invoice_date: String(parsed.invoice_date ?? parsed.date ?? ''),
    items: normalizedItems,
  }
}

// ----------------------------------------------------------------------------
// Helper: extract JSON from text that may be wrapped in markdown fences
// ----------------------------------------------------------------------------
function extractJsonFromText(text: string): any | null {
  try {
    return JSON.parse(text)
  } catch {
    // continue
  }

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim())
    } catch {
      // continue
    }
  }

  const braceMatch = text.match(/\{[\s\S]*\}/)
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[0])
    } catch {
      // continue
    }
  }

  return null
}
