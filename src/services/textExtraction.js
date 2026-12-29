// rcf-library-backend/src/services/textExtraction.js
// Reads the text of a library file ONCE and keeps it, page by page, in
// resource_pages (plus the old combined copy in resource_text.content, which
// older code still reads). A file is read again only when its fingerprint
// (resources.file_sha256) changes.
//  - Normal PDFs (and Word/PowerPoint, converted to PDF): read by code, no AI.
//  - Scanned PDFs, handwriting and images: NOT read here. They are marked
//    'queued' and the AI reading queue (textQueue.js) reads them slowly,
//    within a daily limit, on the Gemini free tier.
// Uses pdfjs-dist (already proven in previewQueue.js), NOT pdf-parse.
// Needs sql/2026-12-22_study_phase1_reading.sql.
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { pool, query } from '../db/pool.js'
import { cleanTitle } from '../utils/titles.js'
import { downloadFromStorage, convertOfficeFileToPdf } from './storage.js'

// Same values previewQueue.js uses (must stay a file:// URL for the worker).
GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')
const STANDARD_FONT_DATA_URL = fileURLToPath(import.meta.resolve('pdfjs-dist/standard_fonts/')) + '/'

// The title saved inside a PDF by whoever made it, or null. For files whose
// name is only a code; "Microsoft Word - x" and the like don't count.
export async function pdfOwnTitle(buffer) {
  let task
  try {
    task = getDocument({ data: new Uint8Array(buffer), standardFontDataUrl: STANDARD_FONT_DATA_URL })
    const doc = await task.promise
    const { info } = await doc.getMetadata()
    const title = cleanTitle(info?.Title)
    return !title || title.length < 4 || title.length > 200 || /^(untitled|microsoft|powerpoint|slide \d|document\d*$|scan)/i.test(title) ? null : title
  } catch {
    return null
  } finally {
    await task?.destroy().catch(() => {})
  }
}

const MAX_PAGES = 400
const MAX_CHARS = 600000
export const MIN_CHARS_PER_PAGE = 40 // below this average, the PDF is almost certainly scanned

export const OFFICE_MIME_TYPES = new Set([
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

// Has sql/2026-12-22_study_phase1_reading.sql been run? Checked once.
let tablesReady = null
export async function readingTablesReady() {
  if (tablesReady) return true
  const r = await query(
    `SELECT to_regclass('public.resource_pages') IS NOT NULL
        AND to_regclass('public.ai_usage_daily') IS NOT NULL
        AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'resource_text' AND column_name = 'source_sha256') AS ok`
  )
  tablesReady = r.rows[0].ok ? true : null
  return Boolean(tablesReady)
}

function notReadyError() {
  const err = new Error('Study reading is being upgraded. Please try again later.')
  err.status = 409 // not 503: the site would think the server is down
  return err
}

// Text of each page, read by code.
async function extractPdfPages(buffer) {
  // The loading task is what gets destroyed: this pdfjs version has no
  // pdf.destroy() (calling it threw, so every PDF used to end up 'failed').
  const task = getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
  })
  const pdf = await task.promise

  try {
    const pageCount = pdf.numPages
    const limit = Math.min(pageCount, MAX_PAGES)
    const pages = []
    let rawChars = 0
    for (let p = 1; p <= limit; p += 1) {
      const page = await pdf.getPage(p)
      const textContent = await page.getTextContent()
      const text = textContent.items.map((item) => item.str || '').join(' ').replace(/\s+/g, ' ').trim()
      page.cleanup()
      pages.push({ page: p, text })
      rawChars += text.length
      if (rawChars >= MAX_CHARS) break
    }
    return { pages, pageCount, rawChars }
  } finally {
    await task.destroy().catch(() => {})
  }
}

// Saves the result of reading a file. pages = [{ page, text }] (empty unless ready).
export async function saveReading(resourceId, { status, pages = [], pageCount = null, method = null, sourceSha = null, error = null }) {
  // Postgres TEXT cannot hold NUL characters, and some PDFs contain them.
  const clean = pages.map((p) => ({ page: p.page, text: String(p.text || '').replace(/\u0000/g, '') }))
  const content = clean.map((p) => `--- page ${p.page} ---\n${p.text}`).join('\n\n').slice(0, MAX_CHARS)
  const queued = status === 'queued'

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // A re-read replaces the old pages of THIS file only.
    await client.query(`DELETE FROM resource_pages WHERE resource_id = $1`, [resourceId])
    for (const p of clean) {
      await client.query(
        `INSERT INTO resource_pages (resource_id, page, text, method) VALUES ($1, $2, $3, $4)
         ON CONFLICT (resource_id, page) DO UPDATE SET text = EXCLUDED.text, method = EXCLUDED.method`,
        [resourceId, p.page, p.text, method || 'code']
      )
    }
    await client.query(
      `INSERT INTO resource_text (resource_id, content, char_count, page_count, pages_extracted, status, error,
                                  extracted_at, source_sha256, method, attempts, next_try_at, queued_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, 0, NULL, CASE WHEN $10 THEN now() END, now())
       ON CONFLICT (resource_id) DO UPDATE SET
         content = EXCLUDED.content, char_count = EXCLUDED.char_count,
         page_count = EXCLUDED.page_count, pages_extracted = EXCLUDED.pages_extracted,
         status = EXCLUDED.status, error = EXCLUDED.error, extracted_at = now(),
         source_sha256 = EXCLUDED.source_sha256, method = EXCLUDED.method,
         attempts = CASE WHEN $10 THEN resource_text.attempts ELSE 0 END,
         next_try_at = NULL,
         queued_at = CASE WHEN $10 THEN COALESCE(resource_text.queued_at, now()) ELSE NULL END,
         updated_at = now()`,
      [resourceId, content, content.length, pageCount, clean.length, status, error, sourceSha, method, queued]
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// Status values a file can have and still not need reading again.
const SETTLED = new Set(['ready', 'unsupported', 'queued', 'reading', 'needs_ocr', 'needs_review'])

// Reads one resource if it hasn't been read (or its file changed).
// resource = { id, file_id, file_type, file_sha256? }. force = read again anyway.
// Returns the status: 'ready' | 'queued' | 'reading' | 'unsupported' | 'failed'
// (the AI queue can later set 'needs_review': read, but an admin should look).
export async function extractResourceText(resource, { force = false } = {}) {
  if (!(await readingTablesReady())) throw notReadyError()
  const { id, file_id: fileId, file_type: mimeType } = resource

  const known = (
    await query(
      `SELECT t.status, t.source_sha256, r.file_sha256
       FROM resources r LEFT JOIN resource_text t ON t.resource_id = r.id WHERE r.id = $1`,
      [id]
    )
  ).rows[0]
  const fileSha = resource.file_sha256 || known?.file_sha256 || null
  // Already read from this same file (or read before fingerprints existed): reuse it.
  if (!force && known?.status && SETTLED.has(known.status) && (!fileSha || !known.source_sha256 || known.source_sha256 === fileSha)) {
    return known.status === 'needs_ocr' ? 'queued' : known.status
  }

  let buffer
  try {
    if (mimeType === 'application/pdf' || OFFICE_MIME_TYPES.has(mimeType)) {
      const original = await downloadFromStorage(fileId)
      const sourceSha = sha256(original)
      if (!known?.file_sha256) await query(`UPDATE resources SET file_sha256 = $2 WHERE id = $1 AND file_sha256 IS NULL`, [id, sourceSha])
      buffer = mimeType === 'application/pdf' ? original : await convertOfficeFileToPdf(fileId, mimeType)
      const out = await extractPdfPages(buffer)
      const avg = out.pages.length ? out.rawChars / out.pages.length : 0
      if (avg >= MIN_CHARS_PER_PAGE) {
        await saveReading(id, { status: 'ready', pages: out.pages, pageCount: out.pageCount, method: 'code', sourceSha })
        return 'ready'
      }
      // Scanned or handwritten: the AI reading queue takes it from here.
      await saveReading(id, { status: 'queued', pageCount: out.pageCount, sourceSha })
      return 'queued'
    }
    if (mimeType && mimeType.startsWith('image/')) {
      await saveReading(id, { status: 'queued', pageCount: 1, sourceSha: fileSha })
      return 'queued'
    }
    await saveReading(id, { status: 'unsupported', sourceSha: fileSha })
    return 'unsupported'
  } catch (err) {
    await saveReading(id, { status: 'failed', sourceSha: fileSha, error: String(err.message || err).slice(0, 300) }).catch(() => {})
    return 'failed'
  }
}

// Pages of a resource that has been read: [{ page, text }].
// Files read before pages were kept separately are split from the old copy.
export async function getResourcePages(resourceId) {
  if (!(await readingTablesReady())) {
    const old = await query(`SELECT content FROM resource_text WHERE resource_id = $1 AND status = 'ready'`, [resourceId])
    return splitPages(old.rows[0]?.content || '')
  }
  const r = await query(`SELECT page, text FROM resource_pages WHERE resource_id = $1 ORDER BY page`, [resourceId])
  if (r.rows.length) return r.rows
  const old = await query(`SELECT content FROM resource_text WHERE resource_id = $1 AND status = 'ready'`, [resourceId])
  return splitPages(old.rows[0]?.content || '')
}

export function splitPages(content) {
  const marks = [...String(content).matchAll(/--- page (\d+) ---\n?/g)]
  if (!marks.length) return content.trim() ? [{ page: 1, text: content.trim() }] : []
  const pages = []
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index + marks[i][0].length
    const end = i + 1 < marks.length ? marks[i + 1].index : content.length
    pages.push({ page: Number(marks[i][1]), text: content.slice(start, end).trim() })
  }
  return pages
}
