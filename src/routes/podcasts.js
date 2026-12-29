// rcf-library-backend/src/routes/podcasts.js
// /api/podcasts — listening (any signed-in member) and managing (admins only,
// checked here on the server). Needs sql/2026-12-29_podcasts.sql.
import { Router } from 'express'
import multer from 'multer'
import sharp from 'sharp'
import rateLimit from 'express-rate-limit'
import { query } from '../db/pool.js'
import { attachUser, requireAuth, requireRole } from '../middleware/auth.js'
import { deleteFromStorage, downloadFromStorage, uploadToStorage } from '../services/storage.js'
import {
  addUploadEpisode, assertCategory, categoriesTableReady, createRssShow, forgetCategories, listCategories, createUploadShow, podcastTablesReady, previewFeed, refreshIfStale,
  refreshShow, searchItunes, spotifyLookup, updateCounts,
} from '../services/podcasts.js'
import { plainText } from '../services/podcastFeed.js'
import { findMoment, likeEscape, searchWords } from '../services/podcastSearch.js'
import { STARTER_PODCASTS } from '../data/starterPodcasts.js'

const router = Router()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CATEGORY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const isAdmin = (user) => user?.role === 'admin' || user?.role === 'superadmin'
const adminOnly = requireRole('admin', 'superadmin')
const lookupLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false })
const artworkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (file.mimetype.startsWith('image/') ? cb(null, true) : cb(new Error('Only images are supported'))),
})

// The artwork image, public (img tags can't send our cookie). Before the
// sign-in check below.
const artCache = new Map()
router.get('/shows/:id/artwork', async (req, res) => {
  if (!UUID_RE.test(req.params.id) || !(await podcastTablesReady())) return res.status(404).end()
  let hit = artCache.get(req.params.id)
  if (!hit) {
    const r = await query(`SELECT artwork_file_id FROM podcast_shows WHERE id = $1`, [req.params.id])
    if (!r.rows[0]?.artwork_file_id) return res.status(404).end()
    try {
      hit = await downloadFromStorage(r.rows[0].artwork_file_id)
    } catch {
      return res.status(404).end()
    }
    artCache.set(req.params.id, hit)
    if (artCache.size > 50) artCache.delete(artCache.keys().next().value)
  }
  res.setHeader('Content-Type', 'image/webp')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  res.send(hit)
})

router.use(attachUser, requireAuth)
router.use(async (req, res, next) => {
  if (await podcastTablesReady()) return next()
  if (req.method === 'GET') return res.json({ ready: false, items: [] })
  res.status(409).json({ error: 'Run the podcasts SQL in Supabase first.' })
})

const SHOW_FIELDS = `s.id, s.title, s.description, s.description_text, s.artwork_url, (s.artwork_file_id IS NOT NULL) AS has_artwork_file,
  s.owner_name, s.website_url, s.category, s.source_type, s.status, s.episode_count, s.latest_episode_at,
  s.last_refreshed_at, s.updated_at`

function shapeShow(row, admin) {
  const out = { ...row }
  if (!admin) {
    delete out.rss_url
    delete out.refresh_error
    delete out.admin_note
  }
  return out
}

// ---------- listening ----------

// GET /api/podcasts?category=sermons&q=faith
router.get('/', async (req, res) => {
  const category = CATEGORY_RE.test(String(req.query.category || '')) ? req.query.category : null
  const q = String(req.query.q || '').trim().slice(0, 80)
  const r = await query(
    `SELECT ${SHOW_FIELDS},
            EXISTS (SELECT 1 FROM podcast_follows f WHERE f.show_id = s.id AND f.user_id = $3) AS following
     FROM podcast_shows s
     WHERE s.status = 'published' AND s.episode_count > 0
       AND ($1::text IS NULL OR s.category = $1)
       AND ($2::text = '' OR s.title ILIKE '%' || $2 || '%' OR s.owner_name ILIKE '%' || $2 || '%' OR s.description_text ILIKE '%' || $2 || '%')
     ORDER BY s.latest_episode_at DESC NULLS LAST
     LIMIT 100`,
    [category, q, req.user.id]
  )
  res.json({ ready: true, items: r.rows })
})

// GET /api/podcasts/episodes/new?category=&limit=20 — newest episodes of published shows.
router.get('/episodes/new', async (req, res) => {
  const category = CATEGORY_RE.test(String(req.query.category || '')) ? req.query.category : null
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50)
  const r = await query(
    `SELECT e.id, e.title, e.artwork_url, e.audio_url, e.resource_id, e.duration_seconds, e.published_at,
            s.id AS show_id, s.title AS show_title, s.artwork_url AS show_artwork_url,
            (s.artwork_file_id IS NOT NULL) AS show_has_artwork_file, s.updated_at AS show_updated_at, s.source_type,
            p.position_seconds, p.completed
     FROM podcast_episodes e
     JOIN podcast_shows s ON s.id = e.show_id AND s.status = 'published'
     LEFT JOIN podcast_progress p ON p.episode_id = e.id AND p.user_id = $2
     WHERE e.playable AND ($1::text IS NULL OR s.category = $1)
     ORDER BY e.published_at DESC NULLS LAST
     LIMIT $3`,
    [category, req.user.id, limit]
  )
  res.json({ items: r.rows })
})

// GET /api/podcasts/continue — episodes started and not finished.
router.get('/continue', async (req, res) => {
  const r = await query(
    `SELECT e.id, e.title, e.artwork_url, e.audio_url, e.resource_id, e.duration_seconds, e.published_at,
            s.id AS show_id, s.title AS show_title, s.artwork_url AS show_artwork_url,
            (s.artwork_file_id IS NOT NULL) AS show_has_artwork_file, s.updated_at AS show_updated_at, s.source_type,
            p.position_seconds, p.duration_seconds AS heard_duration, p.updated_at AS listened_at
     FROM podcast_progress p
     JOIN podcast_episodes e ON e.id = p.episode_id AND e.playable
     JOIN podcast_shows s ON s.id = e.show_id AND s.status = 'published'
     WHERE p.user_id = $1 AND NOT p.completed AND p.position_seconds > 10
     ORDER BY p.updated_at DESC
     LIMIT 20`,
    [req.user.id]
  )
  res.json({ items: r.rows })
})

// GET /api/podcasts/categories — the tabs. count = published shows in it.
router.get('/categories', async (req, res) => {
  const cats = await listCategories()
  const r = await query(
    `SELECT category, COUNT(*)::int AS n FROM podcast_shows
      WHERE status = 'published' AND episode_count > 0 GROUP BY category`
  )
  const counts = Object.fromEntries(r.rows.map((x) => [x.category, x.n]))
  res.json({ items: cats.map((c) => ({ ...c, count: counts[c.id] || 0 })), editable: await categoriesTableReady() })
})

// GET /api/podcasts/search?q=forgetting — shows, and the episodes that match,
// with the part of the notes that matched and, if the notes give a time
// for it, where to start playing.
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80)
  const words = searchWords(q)
  if (!words.length) return res.json({ shows: [], episodes: [] })
  const likes = words.map((w) => `%${likeEscape(w)}%`)

  const shows = await query(
    `SELECT ${SHOW_FIELDS} FROM podcast_shows s
      WHERE s.status = 'published' AND s.episode_count > 0
        AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w
                         WHERE (s.title || ' ' || s.owner_name || ' ' || s.description_text) NOT ILIKE w)
      ORDER BY (s.title ILIKE $2) DESC, s.latest_episode_at DESC NULLS LAST
      LIMIT 6`,
    [likes, `%${likeEscape(q)}%`]
  )

  const eps = await query(
    `SELECT e.id, e.title, e.description, e.artwork_url, e.audio_url, e.resource_id, e.duration_seconds, e.published_at,
            s.id AS show_id, s.title AS show_title, s.artwork_url AS show_artwork_url,
            (s.artwork_file_id IS NOT NULL) AS show_has_artwork_file, s.updated_at AS show_updated_at, s.source_type,
            p.position_seconds, p.completed
       FROM podcast_episodes e
       JOIN podcast_shows s ON s.id = e.show_id AND s.status = 'published'
       LEFT JOIN podcast_progress p ON p.episode_id = e.id AND p.user_id = $3
      WHERE e.playable
        AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w
                         WHERE (e.title || ' ' || regexp_replace(e.description, '<[^>]+>', ' ', 'g')) NOT ILIKE w)
      ORDER BY (e.title ILIKE $2) DESC, e.published_at DESC NULLS LAST
      LIMIT 20`,
    [likes, `%${likeEscape(q)}%`, req.user.id]
  )

  const episodes = eps.rows.map(({ description, ...e }) => ({ ...e, description, match: findMoment({ title: e.title, description }, q, e.duration_seconds) }))
  res.json({ shows: shows.rows, episodes })
})

// GET /api/podcasts/following
router.get('/following', async (req, res) => {
  const r = await query(
    `SELECT ${SHOW_FIELDS} FROM podcast_follows f JOIN podcast_shows s ON s.id = f.show_id AND s.status = 'published'
     WHERE f.user_id = $1 ORDER BY s.latest_episode_at DESC NULLS LAST`,
    [req.user.id]
  )
  res.json({ items: r.rows })
})

// GET /api/podcasts/shows/:id — the show, who added it, and its episodes.
// An old feed is refreshed in the background (Render may have slept).
router.get('/shows/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  const admin = isAdmin(req.user)
  const r = await query(
    `SELECT ${SHOW_FIELDS}, s.rss_url, s.refresh_error, s.admin_note,
            u.name AS added_by_name, u.avatar_url AS added_by_avatar,
            EXISTS (SELECT 1 FROM podcast_follows f WHERE f.show_id = s.id AND f.user_id = $2) AS following,
            (SELECT COUNT(*)::int FROM podcast_follows f WHERE f.show_id = s.id) AS followers
     FROM podcast_shows s LEFT JOIN users u ON u.id = s.added_by
     WHERE s.id = $1`,
    [req.params.id, req.user.id]
  )
  const show = r.rows[0]
  if (!show || (show.status !== 'published' && !admin)) return res.status(404).json({ error: 'Show not found' })
  const refreshing = refreshIfStale(show)

  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100)
  const offset = Math.max(Number(req.query.offset) || 0, 0)
  const eps = await query(
    `SELECT e.id, e.title, e.description, e.artwork_url, e.audio_url, e.resource_id, e.duration_seconds, e.published_at,
            e.season, e.episode_number, e.playable, e.unplayable_reason,
            p.position_seconds, p.completed
     FROM podcast_episodes e
     LEFT JOIN podcast_progress p ON p.episode_id = e.id AND p.user_id = $2
     WHERE e.show_id = $1 AND ($3 OR e.playable)
     ORDER BY e.published_at DESC NULLS LAST, e.created_at DESC
     LIMIT $4 OFFSET $5`,
    [req.params.id, req.user.id, admin, limit, offset]
  )
  res.json({ show: shapeShow(show, admin), episodes: eps.rows, refreshing, isAdmin: admin })
})

router.post('/shows/:id/follow', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  const s = await query(`SELECT 1 FROM podcast_shows WHERE id = $1 AND status = 'published'`, [req.params.id])
  if (!s.rows.length) return res.status(404).json({ error: 'Show not found' })
  await query(`INSERT INTO podcast_follows (user_id, show_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user.id, req.params.id])
  res.json({ ok: true, following: true })
})

router.delete('/shows/:id/follow', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  await query(`DELETE FROM podcast_follows WHERE user_id = $1 AND show_id = $2`, [req.user.id, req.params.id])
  res.json({ ok: true, following: false })
})

// PUT /api/podcasts/episodes/:id/progress { position, duration, completed? }
router.put('/episodes/:id/progress', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid episode' })
  const position = Math.max(0, Math.min(Math.round(Number(req.body?.position) || 0), 24 * 3600))
  const duration = Number(req.body?.duration) > 0 ? Math.min(Math.round(Number(req.body.duration)), 24 * 3600) : null
  const completed = Boolean(req.body?.completed) || Boolean(duration && position >= duration - 30)
  const e = await query(`SELECT 1 FROM podcast_episodes WHERE id = $1`, [req.params.id])
  if (!e.rows.length) return res.status(404).json({ error: 'Episode not found' })
  await query(
    `INSERT INTO podcast_progress (user_id, episode_id, position_seconds, duration_seconds, completed, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (user_id, episode_id) DO UPDATE SET position_seconds = EXCLUDED.position_seconds,
       duration_seconds = COALESCE(EXCLUDED.duration_seconds, podcast_progress.duration_seconds),
       completed = EXCLUDED.completed, updated_at = now()`,
    [req.user.id, req.params.id, completed ? 0 : position, duration, completed]
  )
  // The player found the real length of an episode the feed didn't give one for.
  if (duration) await query(`UPDATE podcast_episodes SET duration_seconds = $2 WHERE id = $1 AND duration_seconds IS NULL`, [req.params.id, duration])
  res.json({ ok: true, completed })
})

// ---------- managing (admins only) ----------

// Icons a category can use (all already loaded by the site).
const CATEGORY_ICONS = [
  'podcasts', 'school', 'lightbulb', 'church', 'menu_book', 'auto_stories', 'science', 'psychology',
  'self_improvement', 'groups', 'diversity_3', 'music_note', 'record_voice_over', 'volunteer_activism',
  'favorite', 'work', 'history_edu', 'newspaper', 'public', 'agriculture', 'computer', 'money',
  'language', 'emoji_events', 'local_library', 'headphones', 'radio', 'forum',
]
const slugify = (label) => String(label).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
const cleanLabel = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40)

async function needCategoriesTable(res) {
  if (await categoriesTableReady()) return true
  res.status(409).json({ error: 'Run sql/2026-12-30_podcast_categories.sql in Supabase first.' })
  return false
}

// GET /api/podcasts/admin/categories — with how many shows (any status) use each.
router.get('/admin/categories', adminOnly, async (req, res) => {
  const cats = await listCategories()
  const r = await query(`SELECT category, COUNT(*)::int AS n FROM podcast_shows GROUP BY category`)
  const counts = Object.fromEntries(r.rows.map((x) => [x.category, x.n]))
  res.json({ items: cats.map((c) => ({ ...c, shows: counts[c.id] || 0 })), icons: CATEGORY_ICONS, editable: await categoriesTableReady() })
})

// POST /api/podcasts/admin/categories { label, icon? }
router.post('/admin/categories', adminOnly, async (req, res) => {
  if (!(await needCategoriesTable(res))) return
  const label = cleanLabel(req.body?.label)
  const id = slugify(label)
  if (!label || !id) return res.status(400).json({ error: 'Give the category a name.' })
  const icon = CATEGORY_ICONS.includes(req.body?.icon) ? req.body.icon : 'podcasts'
  const r = await query(
    `INSERT INTO podcast_categories (id, label, icon, sort_order)
     VALUES ($1, $2, $3, COALESCE((SELECT MAX(sort_order) FROM podcast_categories), 0) + 10)
     ON CONFLICT (id) DO NOTHING RETURNING id, label, icon, sort_order`,
    [id, label, icon]
  )
  if (!r.rows[0]) return res.status(409).json({ error: `There's already a category called ${label}.` })
  forgetCategories()
  res.status(201).json({ item: { ...r.rows[0], shows: 0 } })
})

// PATCH /api/podcasts/admin/categories/:id { label?, icon?, move?: 'up' | 'down' }
router.patch('/admin/categories/:id', adminOnly, async (req, res) => {
  if (!(await needCategoriesTable(res))) return
  const cats = await listCategories()
  const at = cats.findIndex((c) => c.id === req.params.id)
  if (at < 0) return res.status(404).json({ error: 'Category not found' })
  const b = req.body || {}
  if (b.label !== undefined || b.icon !== undefined) {
    const label = b.label !== undefined ? cleanLabel(b.label) : cats[at].label
    if (!label) return res.status(400).json({ error: 'Give the category a name.' })
    const icon = b.icon !== undefined ? (CATEGORY_ICONS.includes(b.icon) ? b.icon : cats[at].icon) : cats[at].icon
    await query(`UPDATE podcast_categories SET label = $2, icon = $3 WHERE id = $1`, [req.params.id, label, icon])
  }
  if (b.move === 'up' || b.move === 'down') {
    const to = b.move === 'up' ? at - 1 : at + 1
    if (to >= 0 && to < cats.length) {
      // Swap the two, then re-number everything in order.
      const order = cats.map((c) => c.id)
      ;[order[at], order[to]] = [order[to], order[at]]
      for (let i = 0; i < order.length; i++) {
        await query(`UPDATE podcast_categories SET sort_order = $2 WHERE id = $1`, [order[i], (i + 1) * 10])
      }
    }
  }
  forgetCategories()
  res.json({ ok: true })
})

// DELETE /api/podcasts/admin/categories/:id — only when no show uses it.
router.delete('/admin/categories/:id', adminOnly, async (req, res) => {
  if (!(await needCategoriesTable(res))) return
  const used = await query(`SELECT COUNT(*)::int AS n FROM podcast_shows WHERE category = $1`, [req.params.id])
  const n = used.rows[0].n
  if (n) return res.status(409).json({ error: `${n} show${n === 1 ? '' : 's'} still in this category. Move ${n === 1 ? 'it' : 'them'} first.` })
  const left = await query(`SELECT COUNT(*)::int AS n FROM podcast_categories`)
  if (left.rows[0].n <= 1) return res.status(409).json({ error: 'Keep at least one category.' })
  await query(`DELETE FROM podcast_categories WHERE id = $1`, [req.params.id])
  forgetCategories()
  res.json({ ok: true })
})

// GET /api/podcasts/admin/search?term=adeboye — Apple iTunes Search (free).
router.get('/admin/search', adminOnly, lookupLimiter, async (req, res) => {
  res.json({ items: await searchItunes(req.query.term) })
})

// GET /api/podcasts/admin/spotify?url=https://open.spotify.com/show/… —
// finds the same show with a public feed, or says it's Spotify-only.
router.get('/admin/spotify', adminOnly, lookupLimiter, async (req, res) => {
  res.json(await spotifyLookup(req.query.url))
})

// POST /api/podcasts/admin/preview { url } — reads the feed, saves nothing.
router.post('/admin/preview', adminOnly, lookupLimiter, async (req, res) => {
  if (!req.body?.url) return res.status(400).json({ error: 'Paste the RSS link' })
  res.json(await previewFeed(String(req.body.url)))
})

// GET /api/podcasts/admin/shows?status=pending
router.get('/admin/shows', adminOnly, async (req, res) => {
  const status = ['pending', 'published', 'hidden'].includes(req.query.status) ? req.query.status : null
  const r = await query(
    `SELECT ${SHOW_FIELDS}, s.rss_url, s.refresh_error, s.admin_note, s.created_at, u.name AS added_by_name
     FROM podcast_shows s LEFT JOIN users u ON u.id = s.added_by
     WHERE ($1::text IS NULL OR s.status = $1)
     ORDER BY s.created_at DESC LIMIT 200`,
    [status]
  )
  res.json({ items: r.rows })
})

// POST /api/podcasts/admin/shows
//   RSS:    { sourceType: 'rss', url, category, status?, itunesId?, adminNote? }
//   Upload: { sourceType: 'upload', title, description, ownerName, category }
router.post('/admin/shows', adminOnly, lookupLimiter, async (req, res) => {
  const b = req.body || {}
  const status = b.status === 'published' ? 'published' : 'pending'
  const id =
    b.sourceType === 'upload'
      ? await createUploadShow({ title: b.title, description: b.description, ownerName: b.ownerName, category: b.category, addedBy: req.user.id })
      : await createRssShow({ url: b.url, category: b.category, status, addedBy: req.user.id, itunesId: Number(b.itunesId) || null, adminNote: b.adminNote })
  res.status(201).json({ id })
})

// POST /api/podcasts/admin/starter-import — adds the tested starter list
// (src/data/starterPodcasts.js) as PENDING. Safe to press twice: shows that
// are already there are skipped.
let starterRunning = false
router.post('/admin/starter-import', adminOnly, lookupLimiter, async (req, res) => {
  if (starterRunning) return res.status(409).json({ error: 'The starter shows are already being added. Wait a minute.' })
  starterRunning = true
  const results = []
  try {
    for (const s of STARTER_PODCASTS) {
      try {
        const id = await createRssShow({ url: s.feedUrl, category: s.category, status: 'pending', addedBy: req.user.id, itunesId: s.itunesId, adminNote: s.adminNote })
        results.push({ feedUrl: s.feedUrl, category: s.category, result: 'added', id })
      } catch (err) {
        results.push({ feedUrl: s.feedUrl, category: s.category, result: err.status === 409 ? 'already added' : 'failed', error: err.status === 409 ? undefined : err.message })
      }
    }
  } finally {
    starterRunning = false
  }
  res.json({ added: results.filter((r) => r.result === 'added').length, results })
})

// PATCH /api/podcasts/admin/shows/:id { title?, descriptionText?, ownerName?, category?, status?, adminNote? }
router.patch('/admin/shows/:id', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  const cur = await query(`SELECT * FROM podcast_shows WHERE id = $1`, [req.params.id])
  const show = cur.rows[0]
  if (!show) return res.status(404).json({ error: 'Show not found' })
  const b = req.body || {}
  const edited = new Set(show.edited_fields || [])
  const next = { ...show }
  if (b.title !== undefined) {
    next.title = String(b.title).trim().slice(0, 200)
    if (!next.title) return res.status(400).json({ error: 'The title cannot be empty' })
    edited.add('title')
  }
  if (b.descriptionText !== undefined) {
    next.description_text = plainText(b.descriptionText, 5000)
    next.description = '' // shown as plain text from now on
    edited.add('description')
  }
  if (b.ownerName !== undefined) {
    next.owner_name = String(b.ownerName).trim().slice(0, 200)
    edited.add('owner_name')
  }
  if (b.category !== undefined) {
    try { await assertCategory(b.category) } catch (err) { return res.status(400).json({ error: err.message }) }
    next.category = b.category
  }
  if (b.adminNote !== undefined) next.admin_note = String(b.adminNote).trim().slice(0, 300)
  if (b.status !== undefined) {
    if (!['pending', 'published', 'hidden'].includes(b.status)) return res.status(400).json({ error: 'Invalid status' })
    if (b.status === 'published') {
      await updateCounts({ query }, show.id)
      const n = await query(`SELECT episode_count FROM podcast_shows WHERE id = $1`, [show.id])
      if (!n.rows[0].episode_count) return res.status(422).json({ error: 'This show has no episodes that play over https, so it cannot be published.' })
    }
    next.status = b.status
  }
  await query(
    `UPDATE podcast_shows SET title = $2, description = $3, description_text = $4, owner_name = $5, category = $6,
       status = $7, admin_note = $8, edited_fields = $9, updated_at = now()
     WHERE id = $1`,
    [show.id, next.title, next.description, next.description_text, next.owner_name, next.category, next.status, next.admin_note, [...edited]]
  )
  res.json({ ok: true })
})

// POST /api/podcasts/admin/shows/:id/refresh — read the feed again now.
router.post('/admin/shows/:id/refresh', adminOnly, lookupLimiter, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  const result = await refreshShow(req.params.id, { force: true })
  const r = await query(`SELECT episode_count, latest_episode_at, last_refreshed_at FROM podcast_shows WHERE id = $1`, [req.params.id])
  res.json({ ok: true, ...result, ...r.rows[0] })
})

// DELETE /api/podcasts/admin/shows/:id — the show, its episodes, follows and
// positions. Library audio files used as episodes stay in the library.
router.delete('/admin/shows/:id', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  const r = await query(`DELETE FROM podcast_shows WHERE id = $1 RETURNING artwork_file_id`, [req.params.id])
  if (!r.rows.length) return res.status(404).json({ error: 'Show not found' })
  if (r.rows[0].artwork_file_id) deleteFromStorage(r.rows[0].artwork_file_id).catch(() => {})
  artCache.delete(req.params.id)
  res.json({ ok: true })
})

// POST /api/podcasts/admin/shows/:id/artwork (multipart: file) — our own shows.
router.post('/admin/shows/:id/artwork', adminOnly, artworkUpload.single('file'), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid show' })
  if (!req.file) return res.status(400).json({ error: 'Choose an image' })
  const cur = await query(`SELECT artwork_file_id FROM podcast_shows WHERE id = $1`, [req.params.id])
  if (!cur.rows.length) return res.status(404).json({ error: 'Show not found' })
  const buffer = await sharp(req.file.buffer, { failOn: 'none' })
    .rotate()
    .resize(1400, 1400, { fit: 'cover' })
    .webp({ quality: 85 })
    .toBuffer()
    .catch(() => null)
  if (!buffer) return res.status(400).json({ error: 'That image could not be opened.' })
  const stored = await uploadToStorage({ buffer, mimetype: 'image/webp', originalname: `podcast-${req.params.id}.webp` }, 'img')
  await query(`UPDATE podcast_shows SET artwork_file_id = $2, updated_at = now() WHERE id = $1`, [req.params.id, stored.fileId])
  artCache.delete(req.params.id)
  if (cur.rows[0].artwork_file_id) deleteFromStorage(cur.rows[0].artwork_file_id).catch(() => {})
  res.json({ ok: true })
})

// POST /api/podcasts/admin/shows/:id/episodes { resourceId, title?, description? }
// Adds an approved library audio (uploaded the normal way) to our own show.
router.post('/admin/shows/:id/episodes', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id) || !UUID_RE.test(String(req.body?.resourceId || ''))) {
    return res.status(400).json({ error: 'Choose an audio from the library' })
  }
  const id = await addUploadEpisode(req.params.id, req.body)
  res.status(201).json({ id })
})

// DELETE /api/podcasts/admin/episodes/:id — our own shows only (an RSS
// episode would come back with the next refresh).
router.delete('/admin/episodes/:id', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid episode' })
  const r = await query(
    `DELETE FROM podcast_episodes e USING podcast_shows s
     WHERE e.id = $1 AND s.id = e.show_id AND s.source_type = 'upload' RETURNING e.show_id`,
    [req.params.id]
  )
  if (!r.rows.length) return res.status(404).json({ error: 'Episode not found (RSS episodes come from the feed)' })
  await updateCounts({ query }, r.rows[0].show_id)
  res.json({ ok: true })
})

export default router
