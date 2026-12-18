// RCFMOUAULIBRARYreact/rcf-library-backend/src/routes/bot.js
// Private API for the WhatsApp bot (rcf-whatsapp-bot). Not for browsers.
// Auth is a shared secret: BOT_API_KEY here must match BOT_API_KEY in the
// bot's .env. If it isn't set, every route here is switched off.
import { Router } from 'express'
import crypto from 'node:crypto'
import { query } from '../db/pool.js'
import { sendPush } from '../services/pushService.js'
import { getBotSettings } from '../services/botSettings.js'
import { ensureGroupSettingsColumn, withGroupDefaults } from '../services/groupSettings.js'
import { ensureChatLogTables, saveChatMessages } from '../services/botChatLog.js'
import { verseOfTheDay, tipOfTheDay } from '../services/dailyInspiration.js'
import { composeReadyDms, ensureWhatsappRequests, SITE_URL } from '../services/whatsappRequests.js'
import multer from 'multer'
import {
  PAST_QUESTION_RE,
  askGroupsForMaterial,
  looksLikeLectureNotes,
  publishBotUpload,
  requestLectureNotes,
} from '../services/aiLibrary.js'

const ACTIVITY_KEEP = 500

const router = Router()

function keyMatches(given, expected) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

router.use((req, res, next) => {
  const expected = process.env.BOT_API_KEY
  if (!expected) return res.status(503).json({ error: 'Bot API is not configured' })
  if (!keyMatches(req.get('x-bot-key'), expected)) return res.status(401).json({ error: 'Unauthorized' })
  next()
})

// GET /bot/announcements/pending — live items the admin ticked "post to
// WhatsApp" for, that were never posted, or are due for their next repeat.
// Same schedule rules as /news so the group and the app agree.
router.get('/announcements/pending', async (req, res) => {
  const result = await query(
    `SELECT id, type, title, message, attachment_url, attachment_mime, link_url, whatsapp_repeat_hours
     FROM announcements
     WHERE post_to_whatsapp = TRUE
       AND (starts_at IS NULL OR starts_at <= now())
       AND (ends_at IS NULL OR ends_at >= now())
       AND (
         daily_start_time IS NULL OR daily_end_time IS NULL
         OR now()::time BETWEEN daily_start_time AND daily_end_time
       )
       AND (
         whatsapp_posted_at IS NULL
         OR (whatsapp_repeat_hours > 0 AND whatsapp_posted_at <= now() - make_interval(hours => whatsapp_repeat_hours))
       )
     ORDER BY created_at ASC
     LIMIT 5`
  )
  res.json({ items: result.rows })
})

// POST /bot/announcements/:id/posted — the bot calls this after posting.
router.post('/announcements/:id/posted', async (req, res) => {
  const result = await query(
    `UPDATE announcements SET whatsapp_posted_at = now() WHERE id = $1 RETURNING id`,
    [req.params.id]
  )
  if (result.rows.length === 0) return res.status(404).json({ error: 'Announcement not found' })
  res.json({ ok: true })
})

// Only one Bro Paul should be running. If a second copy is started somewhere
// with the same key, it can't connect and would overwrite the real one's
// status, so while one is online the others are ignored. Where each copy
// calls from is kept (app_settings 'bot_senders') so it can be found.
let onlineBot = { id: null, at: 0 }
const senders = new Map()
let sendersSavedAt = 0

function noteSender(req, id, state) {
  senders.set(`${id}|${req.ip}`, { id, ip: req.ip, host: String(req.body.host || '').slice(0, 120), agent: String(req.get('user-agent') || '').slice(0, 80), state, at: new Date().toISOString() })
  if (senders.size > 20) senders.delete(senders.keys().next().value)
  if (Date.now() - sendersSavedAt < 60 * 1000) return
  sendersSavedAt = Date.now()
  query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('bot_senders', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify([...senders.values()])]
  ).catch((err) => console.warn('Could not save bot senders:', err.message))
}

// POST /bot/status  { state, qrDataUrl?, phone? } — heartbeat + QR for the
// superadmin page. Replies with { relink } when a superadmin asked the bot
// to log out and show a fresh QR.
router.post('/status', async (req, res) => {
  const { state, qrDataUrl, phone } = req.body || {}
  if (!['connecting', 'qr', 'online', 'offline'].includes(state)) return res.status(400).json({ error: 'Invalid state' })
  const id = String(req.body.instance || 'unknown').slice(0, 60)
  noteSender(req, id, state)
  if (state === 'online') onlineBot = { id, at: Date.now() }
  else if (onlineBot.id !== id && Date.now() - onlineBot.at < 75 * 1000) return res.json({ relink: false })
  const qr = state === 'qr' && typeof qrDataUrl === 'string' && qrDataUrl.startsWith('data:image/') ? qrDataUrl : null

  const result = await query(
    `UPDATE whatsapp_bot_status
     SET state = $1, qr_data_url = $2, phone = COALESCE($3, phone), updated_at = now(),
         relink_requested = CASE WHEN $1 = 'qr' THEN FALSE ELSE relink_requested END
     WHERE id = 1
     RETURNING relink_requested`,
    [state, qr, phone ? String(phone).slice(0, 40) : null]
  )
  res.json({ relink: !!result.rows[0]?.relink_requested })
})

// GET /bot/groups — groups the bot should talk in, and each one's rules
// (who the group is for, which posts are allowed there).
router.get('/groups', async (req, res) => {
  await ensureGroupSettingsColumn()
  const result = await query(`SELECT jid, settings FROM whatsapp_groups WHERE enabled = TRUE`)
  res.json({
    jids: result.rows.map((r) => r.jid),
    settings: Object.fromEntries(result.rows.map((r) => [r.jid, withGroupDefaults(r.settings)])),
  })
})

// POST /bot/groups  { jid, name, memberCount } — the bot reports a group it
// is in. A group seen for the first time waits under "New groups" in the
// admin app (Bro Paul stays silent there) until a superadmin introduces him
// or starts him quietly; every superadmin gets a push about it.
router.post('/groups', async (req, res) => {
  const { jid, name, memberCount } = req.body || {}
  if (typeof jid !== 'string' || !jid.endsWith('@g.us')) return res.status(400).json({ error: 'Invalid group id' })
  const cleanName = name ? String(name).slice(0, 120) : null
  const count = Number.isInteger(memberCount) ? memberCount : null
  await ensureGroupSettingsColumn()

  // A group he was removed from and is now added back to: it waits under
  // "New groups" again (silent until a superadmin starts him there).
  const before = await query(`SELECT settings->>'left' = 'true' AS was_left FROM whatsapp_groups WHERE jid = $1`, [jid])
  const rejoined = !!before.rows[0]?.was_left

  const result = await query(
    `INSERT INTO whatsapp_groups (jid, name, member_count, enabled, settings)
     VALUES ($1, $2, $3, FALSE, '{"started": false}'::jsonb)
     ON CONFLICT (jid) DO UPDATE
       SET name = COALESCE(EXCLUDED.name, whatsapp_groups.name),
           member_count = COALESCE(EXCLUDED.member_count, whatsapp_groups.member_count),
           last_seen_at = now(),
           settings = CASE WHEN $4 THEN (whatsapp_groups.settings - 'left') || '{"started": false}'::jsonb ELSE whatsapp_groups.settings END,
           enabled = CASE WHEN $4 THEN FALSE ELSE whatsapp_groups.enabled END
     RETURNING enabled, (xmax = 0) AS is_new`,
    [jid, cleanName, count, rejoined]
  )
  const { enabled, is_new: isNew } = result.rows[0]

  if (isNew || rejoined) {
    sendPush({
      category: 'updates',
      userIds: await superadminIds(),
      title: rejoined ? 'Bro Paul was added back to a WhatsApp group' : 'Bro Paul joined a new WhatsApp group',
      body: `${cleanName || 'A group'}${count ? ` (${count} members)` : ''}. He's waiting quietly: tap to introduce him or start him there.`,
      url: '/admin/whatsapp',
      tag: `wa-group-${jid}`,
    }).catch((err) => console.error('New group push failed:', err.message))
  }
  res.json({ enabled, isNew, rejoined })
})

async function superadminIds() {
  const admins = await query(`SELECT id FROM users WHERE role = 'superadmin' AND is_suspended = false`)
  return admins.rows.map((r) => r.id)
}

// Marks a group he's no longer in: switched off, shown under "Removed from"
// in the admin app, and treated as new again if he's ever added back.
const LEFT_SQL = `UPDATE whatsapp_groups
  SET enabled = FALSE, settings = settings || '{"left": true, "started": false}'::jsonb
  WHERE jid = ANY($1) AND COALESCE(settings->>'left', 'false') <> 'true'
  RETURNING jid, name`

async function notifyLeft(rows) {
  if (rows.length === 0) return
  const names = rows.map((r) => r.name || 'a group').join(', ')
  sendPush({
    category: 'updates',
    userIds: await superadminIds(),
    title: rows.length === 1 ? 'Bro Paul was removed from a WhatsApp group' : `Bro Paul was removed from ${rows.length} WhatsApp groups`,
    body: `${names}. He's switched off there; add his number back to use him again.`,
    url: '/admin/whatsapp',
    tag: 'wa-group-left',
  }).catch((err) => console.error('Group left push failed:', err.message))
}

// POST /bot/groups/left  { jid } — he was just removed from (or left) a group.
router.post('/groups/left', async (req, res) => {
  const jid = String(req.body?.jid || '')
  if (!jid.endsWith('@g.us')) return res.status(400).json({ error: 'Invalid group id' })
  await ensureGroupSettingsColumn()
  const result = await query(LEFT_SQL, [[jid]])
  notifyLeft(result.rows)
  res.json({ ok: true, marked: result.rowCount })
})

// POST /bot/groups/sync  { jids } — every group he's in right now, sent after
// he reconnects, so groups he was removed from while offline are marked too.
router.post('/groups/sync', async (req, res) => {
  const jids = Array.isArray(req.body?.jids) ? req.body.jids.filter((j) => typeof j === 'string' && j.endsWith('@g.us')) : []
  // An empty list is more likely a glitch than "removed from every group".
  if (jids.length === 0) return res.json({ ok: true, marked: 0 })
  await ensureGroupSettingsColumn()
  const gone = await query(
    `SELECT jid FROM whatsapp_groups WHERE NOT (jid = ANY($1)) AND COALESCE(settings->>'left', 'false') <> 'true'`,
    [jids]
  )
  const result = gone.rows.length ? await query(LEFT_SQL, [gone.rows.map((r) => r.jid)]) : { rows: [], rowCount: 0 }
  notifyLeft(result.rows)
  res.json({ ok: true, marked: result.rowCount })
})

// ---------- Control Center (superadmin page in the admin app) ----------

// GET /bot/config — feature switches + verified RCF facts. The bot reloads
// this every minute, so changes apply without a redeploy.
// GET /bot/daily — today's verse and study tip, the same ones the app and the
// 7am phone push show, for the bot's morning post in the groups.
router.get('/daily', (req, res) => {
  res.json({ verse: verseOfTheDay(), tip: tipOfTheDay() })
})

router.get('/config', async (req, res) => {
  const [settings, facts] = await Promise.all([
    getBotSettings(),
    query(`SELECT title, text FROM whatsapp_bot_facts ORDER BY created_at ASC LIMIT 100`),
  ])
  res.json({ settings, facts: facts.rows })
})

// POST /bot/requests  { title, courseCode?, whatsappId, whatsappName?, groupJid? }
// Someone asked Bro Paul for a material the library doesn't have: file it as
// a material request so admins see it with the others. The same person asking
// for the same thing again doesn't create a second request.
router.post('/requests', async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 200)
  const whatsappId = String(req.body.whatsappId || '').trim().slice(0, 100)
  if (!title || !whatsappId) return res.status(400).json({ error: 'title and whatsappId are required' })
  const courseCode = String(req.body.courseCode || '').trim().slice(0, 20) || null
  const whatsappName = String(req.body.whatsappName || '').trim().slice(0, 80) || null
  // Their whole message, word for word, so admins see exactly what was asked.
  const asked = String(req.body.asked || '').trim().slice(0, 500) || null
  const groupJid = String(req.body.groupJid || '').trim().slice(0, 100)
  const group = groupJid
    ? (await query(`SELECT name FROM whatsapp_groups WHERE jid = $1`, [groupJid]).catch(() => ({ rows: [] }))).rows[0]?.name || 'a WhatsApp group'
    : null

  // type: 'lecture_notes' | 'past_question' | … as Bro Paul understood it.
  const askedText = `${title} ${asked || ''}`
  const type = ['lecture_notes', 'past_question', 'book', 'audio'].includes(req.body.type)
    ? req.body.type
    : PAST_QUESTION_RE.test(askedText)
      ? 'past_question'
      : looksLikeLectureNotes(askedText) || courseCode // a course with no kind named = its notes
        ? 'lecture_notes'
        : null

  await ensureWhatsappRequests()
  const existing = await query(
    `SELECT id FROM material_requests
     WHERE status = 'open' AND lower(title) = lower($1) AND details->>'whatsappId' = $2`,
    [title, whatsappId]
  )
  if (existing.rows.length) return res.json({ ok: true, duplicate: true, ...(await afterRequest(existing.rows[0].id)) })

  const inserted = await query(
    `INSERT INTO material_requests (user_id, title, course_code, notes, details)
     VALUES (NULL, $1, $2, $3, $4) RETURNING id`,
    [
      title,
      courseCode,
      `Asked on WhatsApp${whatsappName ? ` by ${whatsappName}` : ''}${group ? ` in ${group}` : ' (private chat)'}${asked ? `: "${asked}"` : ''}`,
      JSON.stringify({ source: 'whatsapp', whatsappId, whatsappName, group, asked, type }),
    ]
  )
  const extra = await afterRequest(inserted.rows[0].id)

  // Lecture notes: the AI writes them (Bro Paul DMs the link when ready).
  // Past questions: the groups that allow it are asked who has them.
  async function afterRequest(requestId) {
    try {
      if (type === 'lecture_notes') {
        const ai = await requestLectureNotes({ courseCode, title, requestIds: [requestId], requestedBy: `WhatsApp: ${whatsappName || 'member'}` })
        return { aiNotes: ai.status, aiNotesUrl: ai.resourceId ? `${SITE_URL}/library/${ai.resourceId}` : undefined }
      }
      if (type === 'past_question') {
        const settings = await getBotSettings()
        const here = groupJid
          ? (await query(`SELECT settings FROM whatsapp_groups WHERE jid = $1`, [groupJid])).rows[0]?.settings?.askForMaterials === true
          : false
        const askedGroups = await askGroupsForMaterial({ title, courseCode, askerName: whatsappName, skipGroup: groupJid })
        return { askHere: Boolean(settings.askForMaterials && here), askedGroups }
      }
    } catch (err) {
      console.error('Request follow-up failed:', err.message)
    }
    return {}
  }

  const admins = await query(`SELECT id FROM users WHERE role IN ('admin', 'superadmin') AND is_suspended = false`)
  sendPush({
    category: 'updates',
    userIds: admins.rows.map((r) => r.id),
    title: 'New material request from WhatsApp',
    body: `${whatsappName || 'Someone'} asked Bro Paul for "${title}", which the library doesn't have yet.`,
    url: '/admin/requests',
    tag: 'wa-request',
  }).catch((err) => console.error('Request push failed:', err.message))
  res.status(201).json({ ok: true, ...extra })
})

// POST /bot/uploads  multipart: files[] (+ caption, courseCode, type,
// whatsappId, whatsappName, groupJid). Files someone sent Bro Paul for the
// library: several photos become one PDF. Returns where it landed.
const botUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 20 } })
router.post('/uploads', botUpload.array('files', 20), async (req, res) => {
  const settings = await getBotSettings()
  if (!settings.autoUploadMaterials) return res.status(403).json({ error: 'Uploads from WhatsApp are switched off' })
  const files = (req.files || []).map((f) => ({ buffer: f.buffer, mimetype: f.mimetype, originalname: f.originalname }))
  if (!files.length) return res.status(400).json({ error: 'No files' })
  const groupJid = String(req.body.groupJid || '').trim()
  const groupName = groupJid ? (await query(`SELECT name FROM whatsapp_groups WHERE jid = $1`, [groupJid]).catch(() => ({ rows: [] }))).rows[0]?.name || '' : ''
  const result = await publishBotUpload({
    files,
    caption: String(req.body.caption || '').slice(0, 500),
    courseCode: req.body.courseCode || null,
    type: ['lecture_notes', 'past_question', 'book'].includes(req.body.type) ? req.body.type : null,
    whatsappName: String(req.body.whatsappName || '').slice(0, 80),
    whatsappId: String(req.body.whatsappId || '').slice(0, 100),
    givenTitle: String(req.body.title || '').slice(0, 200),
    groupName,
    confirmed: req.body.confirmed === 'true' || req.body.confirmed === true,
  })
  res.status(result.status === 'published' || result.status === 'pending' ? 201 : 200).json(result)
})

// GET /bot/outbox — messages a superadmin asked the bot to send.
// kind 'intro' = introduce himself there (the bot writes it from the group's settings).
router.get('/outbox', async (req, res) => {
  await ensureChatLogTables()
  // "Your book is ready" DMs: one combined message per person (see
  // composeReadyDms); ones still gathering aren't handed out yet.
  await composeReadyDms().catch((err) => console.error('Compose ready DMs failed:', err.message))
  const result = await query(
    `SELECT id, group_jid, text, kind FROM whatsapp_bot_outbox
     WHERE status = 'pending'
       AND (kind IS DISTINCT FROM 'request_ready' OR payload->>'composed' = 'true')
       AND coalesce(kind, '') NOT LIKE 'member\\_%'
     ORDER BY created_at ASC LIMIT 10`
  )
  // Weekly round-ups and we-miss-you DMs to members go out slowly, so
  // WhatsApp never sees a burst: one at a time, at least 2 minutes apart,
  // only 8am to 8pm Lagos time.
  const lagosHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hourCycle: 'h23' }).format(new Date()))
  if (lagosHour >= 8 && lagosHour < 20) {
    const member = await query(
      `SELECT id, group_jid, text, kind FROM whatsapp_bot_outbox
       WHERE status = 'pending' AND kind LIKE 'member\\_%'
         AND NOT EXISTS (SELECT 1 FROM whatsapp_bot_outbox o WHERE o.kind LIKE 'member\\_%' AND o.sent_at > now() - interval '2 minutes')
       ORDER BY created_at ASC LIMIT 1`
    )
    result.rows.push(...member.rows)
  }
  res.json({ items: result.rows })
})

// POST /bot/messages  { messages: [{ chatJid, chatType, chatName, senderName, fromBot, kind, text, at }] }
// Conversations for the admin app's Chats tab, batched by the bot.
router.post('/messages', async (req, res) => {
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(0, 100) : []
  const saved = await saveChatMessages(messages)
  res.json({ saved })
})

// POST /bot/outbox/:id  { status: 'sent' | 'failed', error? }
router.post('/outbox/:id', async (req, res) => {
  const status = req.body?.status === 'sent' ? 'sent' : 'failed'
  const error = status === 'failed' ? String(req.body?.error || 'Unknown error').slice(0, 300) : null
  await query(
    `UPDATE whatsapp_bot_outbox SET status = $2, error = $3, sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE NULL END
     WHERE id = $1 AND status = 'pending'`,
    [req.params.id, status, error]
  )
  // A combined message that failed: the books merged into it failed too.
  if (status === 'failed') {
    await query(`UPDATE whatsapp_bot_outbox SET status = 'failed', error = $2, sent_at = NULL WHERE merged_into = $1`, [req.params.id, error]).catch(() => {})
  }
  res.json({ ok: true })
})

// POST /bot/activity  { events: [{ kind, groupJid, summary }] } — batched
// by the bot. Only the newest ACTIVITY_KEEP rows are kept.
router.post('/activity', async (req, res) => {
  const events = Array.isArray(req.body?.events) ? req.body.events.slice(0, 50) : []
  for (const e of events) {
    if (!e?.kind || !e?.summary) continue
    await query(
      `INSERT INTO whatsapp_bot_activity (kind, group_jid, summary) VALUES ($1, $2, $3)`,
      [String(e.kind).slice(0, 30), e.groupJid ? String(e.groupJid).slice(0, 80) : null, String(e.summary).slice(0, 300)]
    )
  }
  if (events.length) {
    await query(
      `DELETE FROM whatsapp_bot_activity WHERE id < (SELECT COALESCE(MIN(id), 0) FROM (
         SELECT id FROM whatsapp_bot_activity ORDER BY id DESC LIMIT $1) newest)`,
      [ACTIVITY_KEEP]
    )
  }
  res.json({ ok: true })
})

export default router
