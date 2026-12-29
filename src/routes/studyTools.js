// rcf-library-backend/src/routes/studyTools.js
import { Router } from 'express'
import { query } from '../db/pool.js'
import { attachUser, requireAuth, requireRole } from '../middleware/auth.js'
import { requireStudyOpen } from '../middleware/studyAccess.js'
import { listReadingFiles, readingQueueStatus, retryReading, setReadingDailyLimit } from '../services/textQueue.js'
import { readingTablesReady } from '../services/textExtraction.js'
import { buildQuestionSet, MODE_DEFAULTS, QUESTION_TYPES } from '../services/questionGenerator.js'
import { bankReady, COURSE_KEY_SQL } from '../services/questionBank.js'
import { setUserDailyLimit, userAiUsedToday, userDailyLimit } from '../services/studyAi.js'

const router = Router()
router.use(attachUser, requireAuth, requireStudyOpen)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Sets per day. Sets from saved questions cost nothing, so this is generous;
// the AI part has its own per-student limit (app_settings, admin page).
const DAILY_SET_LIMIT = 20
const MAX_NOTES_PER_USER = 500
const ORIGIN_LABEL = { past: 'Past question', ai: 'AI generated' }

function toInt(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(Math.max(Math.round(n), min), max)
}

// ---------- Saved material ----------

router.get('/saved', async (req, res) => {
  const result = await query(
    `SELECT r.id, r.title, r.author, r.course_code, r.thumbnail_url, r.file_type, r.page_count,
            rt.slug AS type, rt.label AS type_label,
            CASE WHEN t.status = 'needs_ocr' THEN 'queued'
                 WHEN t.status = 'needs_review' THEN 'failed'
                 ELSE COALESCE(t.status, 'none') END AS text_status,
            b.created_at AS saved_at
     FROM bookmarks b
     JOIN resources r ON r.id = b.resource_id AND r.status = 'approved'
     JOIN resource_types rt ON rt.id = r.resource_type_id
     LEFT JOIN resource_text t ON t.resource_id = r.id
     WHERE b.user_id = $1
     ORDER BY b.created_at DESC
     LIMIT 200`,
    [req.user.id]
  )
  res.json({ items: result.rows })
})

// ---------- Notes ----------
// Notes are never sent to the AI.

router.get('/notes', async (req, res) => {
  const { resourceId } = req.query
  if (resourceId && !UUID_RE.test(String(resourceId))) return res.status(400).json({ error: 'Invalid resource' })
  const result = await query(
    `SELECT n.id, n.title, n.body, n.resource_id, n.updated_at, r.title AS resource_title
     FROM study_notes n
     LEFT JOIN resources r ON r.id = n.resource_id
     WHERE n.user_id = $1 AND ($2::uuid IS NULL OR n.resource_id = $2::uuid)
     ORDER BY n.updated_at DESC
     LIMIT 200`,
    [req.user.id, resourceId || null]
  )
  res.json({ items: result.rows })
})

router.post('/notes', async (req, res) => {
  const { title, body = '', resourceId = null } = req.body || {}
  const cleanTitle = String(title || '').trim()
  if (!cleanTitle || cleanTitle.length > 120) return res.status(400).json({ error: 'Title is required (max 120 characters)' })
  const cleanBody = String(body).slice(0, 20000)
  if (resourceId !== null && !UUID_RE.test(String(resourceId))) return res.status(400).json({ error: 'Invalid resource' })

  const count = await query(`SELECT COUNT(*)::int AS n FROM study_notes WHERE user_id = $1`, [req.user.id])
  if (count.rows[0].n >= MAX_NOTES_PER_USER) return res.status(400).json({ error: 'You have too many notes. Delete some first.' })

  const inserted = await query(
    `INSERT INTO study_notes (user_id, resource_id, title, body) VALUES ($1, $2, $3, $4) RETURNING id`,
    [req.user.id, resourceId, cleanTitle, cleanBody]
  )
  res.status(201).json({ id: inserted.rows[0].id })
})

router.patch('/notes/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid note' })
  const cleanTitle = String(req.body?.title || '').trim()
  if (!cleanTitle || cleanTitle.length > 120) return res.status(400).json({ error: 'Title is required (max 120 characters)' })
  const cleanBody = String(req.body?.body ?? '').slice(0, 20000)
  const result = await query(
    `UPDATE study_notes SET title = $3, body = $4, updated_at = now()
     WHERE id = $1 AND user_id = $2 RETURNING id`,
    [req.params.id, req.user.id, cleanTitle, cleanBody]
  )
  if (result.rows.length === 0) return res.status(404).json({ error: 'Note not found' })
  res.json({ ok: true })
})

router.delete('/notes/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid note' })
  await query(`DELETE FROM study_notes WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id])
  res.json({ ok: true })
})

// ---------- Past questions already in the library ----------
// GET /past-questions?resourceId=<uuid>  or  ?courseCode=CSC415
// Returns approved past-question files for the same course so students
// can open the real thing instead of (or before) generating with AI.
router.get('/past-questions', async (req, res) => {
  let courseCode = String(req.query.courseCode || '').trim()
  const resourceId = req.query.resourceId ? String(req.query.resourceId) : null
  if (resourceId && !UUID_RE.test(resourceId)) return res.status(400).json({ error: 'Invalid resource' })

  if (!courseCode && resourceId) {
    const src = await query(`SELECT course_code FROM resources WHERE id = $1`, [resourceId])
    courseCode = src.rows[0]?.course_code || ''
  }
  if (!courseCode) return res.json({ items: [] })

  const result = await query(
    `SELECT r.id, r.title, r.course_code, r.thumbnail_url, r.file_type, r.page_count
     FROM resources r
     JOIN resource_types rt ON rt.id = r.resource_type_id
     WHERE rt.slug = 'past_question' AND r.status = 'approved'
       AND upper(r.course_code) = upper($1)
       AND ($2::uuid IS NULL OR r.id <> $2::uuid)
     ORDER BY r.created_at DESC
     LIMIT 10`,
    [courseCode, resourceId]
  )
  res.json({ items: result.rows })
})

// ---------- Courses that have readable library material ----------
// GET /courses -> { items: [{ code, title, materials, pastFiles, saved }], aiLeft }
router.get('/courses', async (req, res) => {
  if (!(await readingTablesReady())) return res.json({ items: [], aiLeft: null })
  const key = COURSE_KEY_SQL('r.course_code')
  const result = await query(
    `SELECT ${key} AS key, MIN(r.course_code) AS code,
            COUNT(*) FILTER (WHERE rt.slug <> 'past_question')::int AS materials,
            COUNT(*) FILTER (WHERE rt.slug = 'past_question')::int AS past_files
     FROM resources r
     JOIN resource_types rt ON rt.id = r.resource_type_id
     JOIN resource_text t ON t.resource_id = r.id AND t.status = 'ready'
     WHERE r.status = 'approved' AND btrim(COALESCE(r.course_code, '')) <> ''
     GROUP BY 1
     ORDER BY 2
     LIMIT 1000`
  )
  const titles = await query(`SELECT ${COURSE_KEY_SQL('code')} AS key, title FROM courses WHERE title IS NOT NULL`).catch(() => ({ rows: [] }))
  const titleOf = new Map(titles.rows.map((c) => [c.key, c.title]))
  let savedOf = new Map()
  let aiLeft = null
  if (await bankReady()) {
    const saved = await query(`SELECT course_key, COUNT(*)::int AS n FROM question_bank WHERE status = 'active' GROUP BY 1`)
    savedOf = new Map(saved.rows.map((s) => [s.course_key, s.n]))
    aiLeft = Math.max(0, (await userDailyLimit()) - (await userAiUsedToday(req.user.id)))
  }
  res.json({
    items: result.rows.map((c) => ({
      code: c.code, title: titleOf.get(c.key) || null, materials: c.materials, pastFiles: c.past_files, saved: savedOf.get(c.key) || 0,
    })),
    aiLeft,
  })
})

// ---------- Question sets ----------

router.get('/question-sets', async (req, res) => {
  const result = await query(
    `SELECT s.id, s.title, s.mode, s.difficulty, s.time_limit_min, s.created_at,
            r.title AS resource_title,
            (SELECT COUNT(*)::int FROM questions q WHERE q.set_id = s.id) AS question_count,
            (SELECT a.score FROM question_attempts a WHERE a.set_id = s.id AND a.user_id = $1
               ORDER BY a.submitted_at DESC LIMIT 1) AS last_score,
            (SELECT a.total FROM question_attempts a WHERE a.set_id = s.id AND a.user_id = $1
               ORDER BY a.submitted_at DESC LIMIT 1) AS last_total
     FROM question_sets s
     LEFT JOIN resources r ON r.id = s.resource_id
     WHERE s.user_id = $1
     ORDER BY s.created_at DESC
     LIMIT 50`,
    [req.user.id]
  )
  res.json({ items: result.rows })
})

async function setsLeftToday(userId) {
  const used = await query(
    `SELECT COUNT(*)::int AS n FROM question_sets
     WHERE user_id = $1
       AND (created_at AT TIME ZONE 'Africa/Lagos')::date = (now() AT TIME ZONE 'Africa/Lagos')::date`,
    [userId]
  )
  return DAILY_SET_LIMIT - used.rows[0].n
}

function readChoices(body) {
  const { mode = 'practice', difficulty = 'medium', type = 'mixed', count } = body || {}
  const defaults = MODE_DEFAULTS[mode]
  if (!defaults) return { error: 'Invalid mode' }
  if (!['easy', 'medium', 'hard'].includes(difficulty)) return { error: 'Invalid difficulty' }
  if (!QUESTION_TYPES[type]) return { error: 'Choose objective, theory or mixed' }
  return { mode, difficulty, type, count: toInt(count ?? defaults.count, 5, 30) }
}

// POST /question-sets/generate { resourceId, mode, difficulty, type, count, pageFrom, pageTo }
// Questions from one library file.
router.post('/question-sets/generate', async (req, res) => {
  const { resourceId, pageFrom, pageTo } = req.body || {}
  if (!UUID_RE.test(String(resourceId || ''))) return res.status(400).json({ error: 'Choose a resource' })
  const choice = readChoices(req.body)
  if (choice.error) return res.status(400).json({ error: choice.error })
  const from = pageFrom ? toInt(pageFrom, 1, 100000) : null
  const to = pageTo ? toInt(pageTo, 1, 100000) : null
  if (from && to && to < from) return res.status(400).json({ error: 'The end page must be after the start page' })
  if ((await setsLeftToday(req.user.id)) <= 0) {
    return res.status(429).json({ error: `You can make ${DAILY_SET_LIMIT} question sets per day. Try again tomorrow.` })
  }

  const built = await buildQuestionSet({ userId: req.user.id, resourceId, ...choice, pageFrom: from, pageTo: to })
  res.status(201).json(built)
})

// POST /question-sets/build { courseCode, topic, type, count, mode }
// Questions for a course (optionally one topic) from all its library material.
router.post('/question-sets/build', async (req, res) => {
  const courseCode = String(req.body?.courseCode || '').trim().slice(0, 20)
  const topic = String(req.body?.topic || '').trim().slice(0, 80)
  if (!courseCode) return res.status(400).json({ error: 'Choose a course' })
  const choice = readChoices(req.body)
  if (choice.error) return res.status(400).json({ error: choice.error })
  if ((await setsLeftToday(req.user.id)) <= 0) {
    return res.status(429).json({ error: `You can make ${DAILY_SET_LIMIT} question sets per day. Try again tomorrow.` })
  }

  const built = await buildQuestionSet({ userId: req.user.id, courseCode, topic, ...choice })
  res.status(201).json(built)
})

const withLabel = (q) => ({ ...q, origin_label: ORIGIN_LABEL[q.origin] || null })

// Answers and explanations are NOT sent here — only after submitting.
router.get('/question-sets/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid set' })
  const set = await query(
    `SELECT s.id, s.title, s.mode, s.difficulty, s.time_limit_min, s.page_from, s.page_to,
            r.title AS resource_title
     FROM question_sets s LEFT JOIN resources r ON r.id = s.resource_id
     WHERE s.id = $1 AND s.user_id = $2`,
    [req.params.id, req.user.id]
  )
  if (set.rows.length === 0) return res.status(404).json({ error: 'Question set not found' })
  const bank = await bankReady()
  const questions = await query(
    `SELECT q.id, q.position, q.kind, q.prompt, q.options, ${bank ? 'q.origin' : 'NULL::text AS origin'}
     FROM questions q WHERE q.set_id = $1 ORDER BY q.position`,
    [req.params.id]
  )
  res.json({ set: set.rows[0], questions: questions.rows.map(withLabel), canReport: bank })
})

// POST /question-sets/:id/attempt { answers: { [questionId]: "B" | "typed text" }, durationSeconds }
// Multiple choice is scored. Short/theory answers are stored and shown
// with the model answer, but not scored.
router.post('/question-sets/:id/attempt', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid set' })
  const owned = await query(`SELECT 1 FROM question_sets WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id])
  if (owned.rows.length === 0) return res.status(404).json({ error: 'Question set not found' })

  const bank = await bankReady()
  const questions = await query(
    `SELECT q.id, q.position, q.kind, q.prompt, q.options, q.answer, q.explanation,
            ${bank ? 'q.origin, q.source_page, src.title AS source_title, src.id AS source_id' : 'NULL::text AS origin, NULL::int AS source_page, NULL::text AS source_title, NULL::uuid AS source_id'}
     FROM questions q ${bank ? `LEFT JOIN resources src ON src.id = q.source_resource_id AND src.status = 'approved'` : ''}
     WHERE q.set_id = $1 ORDER BY q.position`,
    [req.params.id]
  )
  const answers = req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : {}
  const duration = req.body?.durationSeconds == null ? null : toInt(req.body.durationSeconds, 0, 86400)

  let score = 0
  let total = 0
  const stored = {}
  const results = questions.rows.map((q) => {
    const given = answers[q.id] == null ? '' : String(answers[q.id]).trim().slice(0, 2000)
    if (given) stored[q.id] = given
    let correct = null
    if (q.kind === 'mcq') {
      total += 1
      correct = given.toUpperCase() === q.answer
      if (correct) score += 1
    }
    return withLabel({
      id: q.id, position: q.position, kind: q.kind, prompt: q.prompt, options: q.options,
      answer: q.answer, explanation: q.explanation, yourAnswer: given || null, correct,
      origin: q.origin, sourceTitle: q.source_title, sourceId: q.source_id, sourcePage: q.source_page,
    })
  })

  const attempt = await query(
    `INSERT INTO question_attempts (set_id, user_id, score, total, duration_seconds, answers)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [req.params.id, req.user.id, score, total, duration, JSON.stringify(stored)]
  )
  res.json({ attemptId: attempt.rows[0].id, score, total, results })
})

router.delete('/question-sets/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid set' })
  await query(`DELETE FROM question_sets WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id])
  res.json({ ok: true })
})

// ---------- Report a question ----------
// POST /questions/:id/report { reason } — only for a question in your own set.
router.post('/questions/:id/report', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid question' })
  if (!(await bankReady())) return res.status(409).json({ error: 'Reporting is not switched on yet.' })
  const reason = String(req.body?.reason || '').trim().slice(0, 500)
  const q = await query(
    `SELECT q.id, q.bank_question_id FROM questions q JOIN question_sets s ON s.id = q.set_id
     WHERE q.id = $1 AND s.user_id = $2`,
    [req.params.id, req.user.id]
  )
  if (!q.rows.length) return res.status(404).json({ error: 'Question not found' })
  await query(
    `INSERT INTO question_reports (question_id, bank_question_id, user_id, reason)
     VALUES ($1, $2, $3, $4) ON CONFLICT (question_id, user_id) DO NOTHING`,
    [q.rows[0].id, q.rows[0].bank_question_id, req.user.id, reason]
  )
  res.json({ ok: true })
})

// ---------- Admin: AI reading queue ----------
const adminOnly = requireRole('admin', 'superadmin')

// GET /reading-queue — how much of the library has been read, the queue,
// today's AI use against the daily limits, and the question bank.
router.get('/reading-queue', adminOnly, async (req, res) => {
  if (!(await readingTablesReady())) return res.json({ ready: false })
  res.json({ ready: true, ...(await readingQueueStatus()) })
})

// PATCH /reading-queue { dailyLimit?, userDailyLimit? } — super admin only.
router.patch('/reading-queue', requireRole('superadmin'), async (req, res) => {
  if (!(await readingTablesReady())) return res.status(409).json({ error: 'Run the phase 1 SQL first.' })
  const out = {}
  if (req.body?.dailyLimit !== undefined) {
    const n = toInt(req.body.dailyLimit, 0, 1000)
    if (n === null) return res.status(400).json({ error: 'Enter a number from 0 to 1000' })
    await setReadingDailyLimit(n)
    out.dailyLimit = n
  }
  if (req.body?.userDailyLimit !== undefined) {
    if (!(await bankReady())) return res.status(409).json({ error: 'Run the question bank SQL first.' })
    const n = toInt(req.body.userDailyLimit, 0, 100)
    if (n === null) return res.status(400).json({ error: 'Enter a number from 0 to 100' })
    await setUserDailyLimit(n)
    out.userDailyLimit = n
  }
  res.json({ ok: true, ...out })
})

// GET /reading-files?status=pending|reading|done|failed|needs_review|unsupported
router.get('/reading-files', adminOnly, async (req, res) => {
  if (!(await readingTablesReady())) return res.json({ items: [] })
  const items = await listReadingFiles(String(req.query.status || 'failed'))
  if (!items) return res.status(400).json({ error: 'Invalid status' })
  res.json({ items })
})

// POST /reading-files/:id/retry — read the file again from scratch.
router.post('/reading-files/:id/retry', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid file' })
  if (!(await readingTablesReady())) return res.status(409).json({ error: 'Run the phase 1 SQL first.' })
  const result = await retryReading(req.params.id)
  if (!result) return res.status(404).json({ error: 'File not found' })
  if (result === 'reading') return res.status(409).json({ error: 'The AI is reading this file right now.' })
  res.json({ ok: true })
})

// ---------- Admin: reported questions ----------
// GET /question-reports?status=open|kept|removed
router.get('/question-reports', adminOnly, async (req, res) => {
  if (!(await bankReady())) return res.json({ items: [] })
  const status = ['open', 'kept', 'removed'].includes(req.query.status) ? req.query.status : 'open'
  // The reporter is not shown: admins judge the question, not the student.
  const r = await query(
    `SELECT qr.id, qr.reason, qr.status, qr.created_at, qr.bank_question_id,
            COALESCE(b.kind, q.kind) AS kind, COALESCE(b.prompt, q.prompt) AS prompt,
            COALESCE(b.options, q.options) AS options, COALESCE(b.answer, q.answer) AS answer,
            COALESCE(b.explanation, q.explanation) AS explanation, COALESCE(b.origin, q.origin) AS origin,
            COALESCE(b.source_page, q.source_page) AS source_page, b.evidence,
            src.id AS source_id, src.title AS source_title,
            (SELECT COUNT(*)::int FROM question_reports x
              WHERE x.status = 'open' AND x.bank_question_id = qr.bank_question_id) AS open_reports
     FROM question_reports qr
     LEFT JOIN questions q ON q.id = qr.question_id
     LEFT JOIN question_bank b ON b.id = qr.bank_question_id
     LEFT JOIN resources src ON src.id = COALESCE(b.source_resource_id, q.source_resource_id)
     WHERE qr.status = $1
     ORDER BY qr.created_at DESC
     LIMIT 100`,
    [status]
  )
  res.json({ items: r.rows.map(withLabel) })
})

// PATCH /question-reports/:id { action: 'keep' | 'remove' }
// remove = hide the question from the bank for everyone. Every open report
// on the same question is closed with it.
router.patch('/question-reports/:id', adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid report' })
  if (!(await bankReady())) return res.status(409).json({ error: 'Run the question bank SQL first.' })
  const action = req.body?.action
  if (!['keep', 'remove'].includes(action)) return res.status(400).json({ error: 'Choose keep or remove' })
  const rep = await query(`SELECT id, bank_question_id FROM question_reports WHERE id = $1`, [req.params.id])
  if (!rep.rows.length) return res.status(404).json({ error: 'Report not found' })
  const bankId = rep.rows[0].bank_question_id
  if (action === 'remove' && bankId) await query(`UPDATE question_bank SET status = 'hidden' WHERE id = $1`, [bankId])
  await query(
    `UPDATE question_reports SET status = $3, resolved_by = $4, resolved_at = now()
     WHERE id = $1 OR ($2::uuid IS NOT NULL AND bank_question_id = $2::uuid AND status = 'open')`,
    [req.params.id, bankId, action === 'keep' ? 'kept' : 'removed', req.user.id]
  )
  res.json({ ok: true })
})

export default router
