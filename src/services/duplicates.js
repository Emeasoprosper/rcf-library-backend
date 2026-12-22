import crypto from 'node:crypto'
import { query } from '../db/pool.js'
import { streamFromStorage } from './storage.js'
import { readPdf } from '../utils/pdfText.js'

// One copy of each file in the library. Every file gets a fingerprint
// (SHA-256 of its bytes); an upload whose fingerprint matches a book that's
// in the library (live or waiting for review) is refused with a link to it.
// A deleted book's row is gone, so it can be uploaded again. A rejected one
// can be sent again too.
let ready = null
export function ensureFingerprints() {
  ready ||= query(`
    ALTER TABLE resources ADD COLUMN IF NOT EXISTS file_sha256 TEXT;
    CREATE INDEX IF NOT EXISTS idx_resources_sha256 ON resources (file_sha256) WHERE file_sha256 IS NOT NULL;
    ALTER TABLE resources ADD COLUMN IF NOT EXISTS text_sig INTEGER[];
    CREATE INDEX IF NOT EXISTS idx_resources_text_sig ON resources USING GIN (text_sig);
  `).catch((err) => {
    ready = null
    throw err
  })
  return ready
}

export const fingerprint = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

// Several photos sent as one upload: fingerprint of the photos themselves
// (the PDF made from them differs every time, it carries a date).
export function fingerprintAll(buffers) {
  if (buffers.length === 1) return fingerprint(buffers[0])
  const h = crypto.createHash('sha256')
  for (const b of buffers) h.update(fingerprint(b))
  return h.digest('hex')
}

// { id, title, status } of the copy already in the library, or null.
export async function findDuplicate(sha) {
  if (!sha) return null
  await ensureFingerprints()
  const r = await query(
    `SELECT id, title, status FROM resources WHERE file_sha256 = $1 AND status IN ('approved', 'pending')
     ORDER BY (status = 'approved') DESC, created_at LIMIT 1`,
    [sha]
  )
  return r.rows[0] || null
}

// ---------- same book, different file ----------
// The same book saved again, renamed, compressed or exported to PDF again
// has different bytes but the same words. Its "content fingerprint" is made
// from the words of its first pages: every run of 5 words is hashed, and
// the 64 smallest hashes are kept. Two books whose fingerprints mostly agree
// are the same book. Scanned PDFs with no text get none (only the exact-file
// check above applies to them).
const SIG_PAGES = 8
const SIG_WORDS = 3000
const SIG_SIZE = 64
const MIN_SHINGLES = 150 // too little text to judge (a cover page, a 1-page notice)
const SAME_BOOK = 0.6

export function textSignature(text) {
  const words = String(text || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean).slice(0, SIG_WORDS)
  const hashes = new Set()
  for (let i = 0; i + 5 <= words.length; i++) {
    hashes.add(crypto.createHash('md5').update(words.slice(i, i + 5).join(' ')).digest().readInt32LE(0))
  }
  if (hashes.size < MIN_SHINGLES) return null
  return [...hashes].sort((a, b) => a - b).slice(0, SIG_SIZE)
}

// How much of the two books is the same, from 0 to 1.
export function sameness(a, b) {
  if (!a?.length || !b?.length) return 0
  const inB = new Set(b)
  const union = [...new Set([...a, ...b])].sort((x, y) => x - y).slice(0, SIG_SIZE)
  const inA = new Set(a)
  return union.filter((h) => inA.has(h) && inB.has(h)).length / union.length
}

// The content fingerprint of a file, or null (not a PDF, or no readable text).
export async function contentSignature(buffer, mimetype) {
  if (!buffer || !/pdf/i.test(mimetype || '')) return null
  return textSignature((await readPdf(buffer, { maxPages: SIG_PAGES })).text)
}

// { id, title, status } of a book in the library with the same content, or null.
export async function findSameContent(sig) {
  if (!sig?.length) return null
  await ensureFingerprints()
  const r = await query(
    `SELECT id, title, status, text_sig FROM resources
     WHERE text_sig && $1::int[] AND status IN ('approved', 'pending')
     LIMIT 40`,
    [sig]
  )
  let best = null
  for (const row of r.rows) {
    const score = sameness(sig, row.text_sig)
    if (score >= SAME_BOOK && (!best || score > best.score || (score === best.score && row.status === 'approved'))) best = { ...row, score }
  }
  if (!best) return null
  return { id: best.id, title: best.title, status: best.status }
}

export async function saveSignature(resourceId, sig) {
  await ensureFingerprints()
  await query(`UPDATE resources SET text_sig = $2 WHERE id = $1`, [resourceId, sig?.length ? sig : '{}'])
}

// Books added before fingerprints existed: worked through quietly in the
// background, one file at a time (streamed, so big files don't fill memory).
let backfilling = false
const skip = new Set()
export async function backfillFingerprints() {
  if (backfilling) return
  backfilling = true
  let done = 0
  try {
    await ensureFingerprints()
    for (;;) {
      const r = await query(
        `SELECT id, file_id FROM resources
         WHERE file_sha256 IS NULL AND file_id IS NOT NULL AND storage_provider = 'google_drive' AND NOT (id = ANY($1::uuid[]))
         ORDER BY created_at LIMIT 1`,
        [[...skip]]
      )
      const row = r.rows[0]
      if (!row) break
      try {
        const { sha } = await readStored(row)
        await query(`UPDATE resources SET file_sha256 = $2 WHERE id = $1`, [row.id, sha])
        done += 1
      } catch (err) {
        skip.add(row.id)
        console.warn(`Fingerprint skipped for ${row.id}:`, err.message)
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    if (done) console.log(`Fingerprinted ${done} older library files`)
    done = 0
    // Content fingerprints for older PDFs ('{}' = looked, no readable text).
    for (;;) {
      const r = await query(
        `SELECT id, file_id, file_type FROM resources
         WHERE text_sig IS NULL AND file_id IS NOT NULL AND storage_provider = 'google_drive'
           AND file_type ILIKE '%pdf%' AND status IN ('approved', 'pending') AND NOT (id = ANY($1::uuid[]))
         ORDER BY created_at LIMIT 1`,
        [[...skip]]
      )
      const row = r.rows[0]
      if (!row) break
      try {
        const { buffer } = await readStored(row, { keep: true })
        await saveSignature(row.id, buffer ? await contentSignature(buffer, row.file_type) : null)
        done += 1
      } catch (err) {
        skip.add(row.id)
        console.warn(`Content fingerprint skipped for ${row.id}:`, err.message)
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    if (done) console.log(`Content-fingerprinted ${done} older PDFs`)
  } catch (err) {
    console.warn('Fingerprint backfill stopped:', err.message)
  } finally {
    backfilling = false
  }
}

// Streams a stored file: its SHA-256, and (keep) the bytes when small enough to read.
const KEEP_MAX = 60 * 1024 * 1024
async function readStored(row, { keep = false } = {}) {
  const { data } = await streamFromStorage(row.file_id)
  const h = crypto.createHash('sha256')
  const chunks = []
  let size = 0
  await new Promise((resolve, reject) => {
    data.on('data', (chunk) => {
      h.update(chunk)
      size += chunk.length
      if (keep && size <= KEEP_MAX) chunks.push(chunk)
    })
    data.on('end', resolve)
    data.on('error', reject)
  })
  return { sha: h.digest('hex'), buffer: keep && size <= KEEP_MAX ? Buffer.concat(chunks) : null }
}

export function startFingerprintBackfill() {
  setTimeout(backfillFingerprints, 60 * 1000) // after start-up settles
  setInterval(backfillFingerprints, 6 * 60 * 60 * 1000).unref?.()
}
