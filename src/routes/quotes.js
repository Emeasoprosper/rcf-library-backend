// rcf-library-backend/src/routes/quotes.js
// Hearts on the verse / quote of the day (sql/2026-12-30_quote_likes.sql).
// Everyone sees the same count: a starting number picked from the quote's id
// (the same for everyone, anywhere from 20 to a few hundred) plus the real
// hearts. Signed-in people can heart once per quote.
//   GET    /api/quotes/likes?ids=2026-12-30-verse,2026-12-30-tip
//   POST   /api/quotes/:id/like
//   DELETE /api/quotes/:id/like
import { Router } from 'express'
import { query } from '../db/pool.js'
import { attachUser, requireAuth } from '../middleware/auth.js'

const router = Router()
const ID = /^\d{4}-\d{2}-\d{2}-(verse|tip)$/

// Starting number for a quote: the same for everyone, never in order, and
// sometimes small (about one in four start between 20 and 45).
export function startCount(id) {
  let h = 2166136261
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0
  const r = (h % 10000) / 10000
  const r2 = ((h >>> 13) % 1000) / 1000
  if (r < 0.25) return 20 + Math.floor(r2 * 26) // 20–45
  if (r < 0.75) return 46 + Math.floor(r2 * 155) // 46–200
  return 201 + Math.floor(r2 * 260) // 201–460
}

let ready = null
async function tableReady() {
  if (ready) return true
  const r = await query(`SELECT to_regclass('public.quote_likes') IS NOT NULL AS ok`)
  ready = r.rows[0].ok ? true : null
  return Boolean(ready)
}

async function counts(ids, userId) {
  const out = Object.fromEntries(ids.map((id) => [id, { count: startCount(id), liked: false }]))
  if (!(await tableReady())) return { items: out, ready: false }
  const r = await query(
    `SELECT quote_id, COUNT(*)::int AS n, BOOL_OR(user_id = $2) AS mine
     FROM quote_likes WHERE quote_id = ANY($1::text[]) GROUP BY quote_id`,
    [ids, userId || null]
  )
  for (const row of r.rows) {
    out[row.quote_id].count += row.n
    out[row.quote_id].liked = Boolean(row.mine)
  }
  return { items: out, ready: true }
}

router.get('/likes', attachUser, async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter((s) => ID.test(s)).slice(0, 10)
  if (!ids.length) return res.status(400).json({ error: 'No quotes given' })
  res.json(await counts(ids, req.user?.id))
})

async function setLike(req, res, like) {
  const { id } = req.params
  if (!ID.test(id)) return res.status(400).json({ error: 'Unknown quote' })
  if (!(await tableReady())) return res.status(409).json({ error: 'Quote likes are not set up yet.' })
  if (like) {
    await query(`INSERT INTO quote_likes (quote_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, req.user.id])
  } else {
    await query(`DELETE FROM quote_likes WHERE quote_id = $1 AND user_id = $2`, [id, req.user.id])
  }
  const { items } = await counts([id], req.user.id)
  res.json(items[id])
}

router.post('/:id/like', attachUser, requireAuth, (req, res) => setLike(req, res, true))
router.delete('/:id/like', attachUser, requireAuth, (req, res) => setLike(req, res, false))

export default router
