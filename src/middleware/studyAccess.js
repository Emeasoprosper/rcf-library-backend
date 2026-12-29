// rcf-library-backend/src/middleware/studyAccess.js
// The Study space is "Reserved" until the super admin switches it on
// (app_settings 'study_space_enabled', the switch on the admin dashboard,
// PATCH /presence/study-space). Hiding the buttons isn't enough: while it's
// off, students are refused here too. Admins can always use it to test.
// Use after attachUser + requireAuth.
import { query } from '../db/pool.js'

const KEY = 'study_space_enabled'
const CACHE_MS = 30 * 1000
let cached = { at: 0, on: false }

async function studyOpen() {
  if (Date.now() - cached.at < CACHE_MS) return cached.on
  const r = await query(`SELECT value FROM app_settings WHERE key = $1`, [KEY])
  cached = { at: Date.now(), on: r.rows[0]?.value === 'true' }
  return cached.on
}

// Lets the switch take effect at once on this server.
export function forgetStudySwitch() {
  cached = { at: 0, on: false }
}

export async function requireStudyOpen(req, res, next) {
  if (req.user?.role === 'admin' || req.user?.role === 'superadmin') return next()
  if (await studyOpen()) return next()
  res.status(403).json({ error: 'The Study space is not open yet.' })
}
