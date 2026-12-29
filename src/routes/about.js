// rcf-library-backend/src/routes/about.js
// The About page's developer folder: name, role, bio, links and photos.
// Anyone can read it; only admins can change it (checked here, not just by
// hiding buttons). Photos live in the Drive IMG folder and are served
// through this server, like home-rail pictures.
// Needs sql/2026-12-29_about_page.sql; before that it answers with an empty
// profile and refuses changes.
import { Router } from 'express'
import multer from 'multer'
import sharp from 'sharp'
import { query } from '../db/pool.js'
import { attachUser, requireAuth, requireRole } from '../middleware/auth.js'
import { deleteFromStorage, downloadFromStorage, uploadToStorage } from '../services/storage.js'

const router = Router()
const adminOnly = [attachUser, requireAuth, requireRole('admin', 'superadmin')]
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_PHOTOS = 24
const MAX_LINKS = 8
const FALLBACK = { name: 'Emeaso Prosper', role: '', bio: '', links: [{ label: 'Portfolio', url: 'https://emeaso-prosper.vercel.app/' }], main_photo_id: null }

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!/^image\/(jpeg|png|webp|gif|heic|heif|avif)$/.test(file.mimetype)) return cb(new Error('Only photos (JPG, PNG, WebP) are supported'))
    cb(null, true)
  },
})

let ready = null
async function tablesReady() {
  if (ready) return true
  const r = await query(
    `SELECT to_regclass('public.about_profile') IS NOT NULL AND to_regclass('public.about_photos') IS NOT NULL AS ok`
  )
  ready = r.rows[0].ok ? true : null
  return Boolean(ready)
}
async function needTables(req, res, next) {
  if (await tablesReady()) return next()
  res.status(409).json({ error: 'Run the About page SQL in Supabase first.' })
}

// Smaller file, turned the right way up, and with the hidden details
// (camera, GPS location) removed: sharp drops them unless asked to keep them.
async function preparePhoto(file) {
  const buffer = await sharp(file.buffer, { failOn: 'none' })
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer()
  return { buffer, mimetype: 'image/webp', originalname: `about-${Date.now()}.webp` }
}

function cleanLinks(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const l of raw.slice(0, MAX_LINKS)) {
    const label = String(l?.label || '').trim().slice(0, 40)
    let url
    try {
      url = new URL(String(l?.url || '').trim())
    } catch {
      return null
    }
    if (!['https:', 'http:', 'mailto:'].includes(url.protocol) || !label) return null
    out.push({ label, url: url.toString() })
  }
  return out
}

async function readAll() {
  const profile = await query(`SELECT name, role, bio, links, main_photo_id, updated_at FROM about_profile WHERE id = 1`)
  const photos = await query(
    `SELECT id, caption, sort_order, updated_at FROM about_photos ORDER BY sort_order, created_at`
  )
  return {
    ready: true,
    profile: profile.rows[0] || { name: '', role: '', bio: '', links: [], main_photo_id: null },
    photos: photos.rows,
  }
}

// GET /api/about
router.get('/', async (req, res) => {
  if (!(await tablesReady())) {
    // Only what the old "Built by" footer already said.
    return res.json({ ready: false, profile: FALLBACK, photos: [] })
  }
  res.json(await readAll())
})

// PATCH /api/about { name, role, bio, links, mainPhotoId }
router.patch('/', ...adminOnly, needTables, async (req, res) => {
  const b = req.body || {}
  const name = String(b.name ?? '').trim().slice(0, 80)
  const role = String(b.role ?? '').trim().slice(0, 120)
  const bio = String(b.bio ?? '').trim().slice(0, 1500)
  const links = cleanLinks(b.links ?? [])
  if (!links) return res.status(400).json({ error: 'Each link needs a name and a web address starting with https://' })
  let mainPhotoId = b.mainPhotoId || null
  if (mainPhotoId) {
    if (!UUID_RE.test(String(mainPhotoId))) return res.status(400).json({ error: 'Invalid photo' })
    const found = await query(`SELECT 1 FROM about_photos WHERE id = $1`, [mainPhotoId])
    if (!found.rows.length) mainPhotoId = null
  }
  await query(
    `INSERT INTO about_profile (id, name, role, bio, links, main_photo_id, updated_by, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, bio = EXCLUDED.bio,
       links = EXCLUDED.links, main_photo_id = EXCLUDED.main_photo_id,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [name, role, bio, JSON.stringify(links), mainPhotoId, req.user.id]
  )
  res.json(await readAll())
})

// POST /api/about/photos  (multipart: file, caption?)
router.post('/photos', ...adminOnly, needTables, photoUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a photo' })
  const count = await query(`SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order), 0) AS last FROM about_photos`)
  if (count.rows[0].n >= MAX_PHOTOS) return res.status(400).json({ error: `You can keep up to ${MAX_PHOTOS} photos. Delete one first.` })
  const photo = await preparePhoto(req.file).catch(() => null)
  if (!photo) return res.status(400).json({ error: 'That photo could not be opened. Try a JPG or PNG.' })
  const stored = await uploadToStorage(photo, 'img', { makePublic: false })
  const inserted = await query(
    `INSERT INTO about_photos (file_id, mime_type, caption, sort_order, uploaded_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [stored.fileId, photo.mimetype, String(req.body?.caption || '').trim().slice(0, 120), count.rows[0].last + 1, req.user.id]
  )
  // The first photo becomes the main one until an admin picks another.
  await query(`UPDATE about_profile SET main_photo_id = $1 WHERE id = 1 AND main_photo_id IS NULL`, [inserted.rows[0].id])
  res.status(201).json(await readAll())
})

// PUT /api/about/photos/order { ids: [...] } — new order, first to last.
router.put('/photos/order', ...adminOnly, needTables, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id) => UUID_RE.test(String(id))) : []
  if (!ids.length) return res.status(400).json({ error: 'Nothing to reorder' })
  for (let i = 0; i < ids.length; i += 1) {
    await query(`UPDATE about_photos SET sort_order = $2 WHERE id = $1`, [ids[i], i + 1])
  }
  res.json(await readAll())
})

// PUT /api/about/photos/:id/file  (multipart: file) — replace the picture, keep its place.
router.put('/photos/:id/file', ...adminOnly, needTables, photoUpload.single('file'), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid photo' })
  if (!req.file) return res.status(400).json({ error: 'Choose a photo' })
  const old = await query(`SELECT file_id FROM about_photos WHERE id = $1`, [req.params.id])
  if (!old.rows.length) return res.status(404).json({ error: 'Photo not found' })
  const photo = await preparePhoto(req.file).catch(() => null)
  if (!photo) return res.status(400).json({ error: 'That photo could not be opened. Try a JPG or PNG.' })
  const stored = await uploadToStorage(photo, 'img', { makePublic: false })
  await query(`UPDATE about_photos SET file_id = $2, mime_type = $3, updated_at = now() WHERE id = $1`, [req.params.id, stored.fileId, photo.mimetype])
  imageCache.delete(req.params.id)
  deleteFromStorage(old.rows[0].file_id).catch((err) => console.warn('About: old photo not deleted from Drive:', err.message))
  res.json(await readAll())
})

// PATCH /api/about/photos/:id { caption }
router.patch('/photos/:id', ...adminOnly, needTables, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid photo' })
  const r = await query(
    `UPDATE about_photos SET caption = $2, updated_at = now() WHERE id = $1 RETURNING id`,
    [req.params.id, String(req.body?.caption || '').trim().slice(0, 120)]
  )
  if (!r.rows.length) return res.status(404).json({ error: 'Photo not found' })
  res.json(await readAll())
})

// DELETE /api/about/photos/:id
router.delete('/photos/:id', ...adminOnly, needTables, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid photo' })
  const r = await query(`DELETE FROM about_photos WHERE id = $1 RETURNING file_id`, [req.params.id])
  if (!r.rows.length) return res.status(404).json({ error: 'Photo not found' })
  // The main photo was deleted: the next one in line takes its place.
  await query(
    `UPDATE about_profile SET main_photo_id = (SELECT id FROM about_photos ORDER BY sort_order, created_at LIMIT 1)
     WHERE id = 1 AND (main_photo_id = $1 OR main_photo_id IS NULL)`,
    [req.params.id]
  )
  imageCache.delete(req.params.id)
  deleteFromStorage(r.rows[0].file_id).catch((err) => console.warn('About: photo not deleted from Drive:', err.message))
  res.json(await readAll())
})

// GET /api/about/photos/:id/image — public (img tags can't send our cookie).
const imageCache = new Map() // id -> { buffer, type }; small, newest kept
router.get('/photos/:id/image', async (req, res) => {
  if (!UUID_RE.test(req.params.id) || !(await tablesReady())) return res.status(404).end()
  let hit = imageCache.get(req.params.id)
  if (!hit) {
    const r = await query(`SELECT file_id, mime_type FROM about_photos WHERE id = $1`, [req.params.id])
    if (!r.rows.length) return res.status(404).end()
    try {
      hit = { buffer: await downloadFromStorage(r.rows[0].file_id), type: r.rows[0].mime_type }
    } catch (err) {
      console.warn('About photo failed to load:', err.message)
      return res.status(404).end() // not 5xx: that would make the site think the server is down
    }
    imageCache.set(req.params.id, hit)
    if (imageCache.size > 30) imageCache.delete(imageCache.keys().next().value)
  }
  res.setHeader('Content-Type', hit.type)
  // The address carries ?v=<updated_at>, so a replaced photo gets a new address.
  res.setHeader('Cache-Control', 'public, max-age=604800')
  res.send(hit.buffer)
})

export default router
