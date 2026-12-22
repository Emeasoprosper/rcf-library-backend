// Keeping members coming back:
//  - Weekly round-up (Saturday from 10am Lagos): new books of the week by
//    email to everyone, and by WhatsApp from Bro Paul to those who saved a
//    WhatsApp number.
//  - "We miss you": someone who hasn't opened the library for 14 days gets
//    ONE reminder, by phone notification if they have them, else WhatsApp,
//    else email. Not again for another 14 days.
//  - Password reset codes (routes/auth.js) go out by email and WhatsApp.
// Members can turn email or WhatsApp off on the Notifications page
// (push_prefs.email / push_prefs.whatsapp), and every email has a one-tap
// unsubscribe link. Email needs BREVO_API_KEY and MAIL_FROM_EMAIL; without
// them everything else still works.
import crypto from 'node:crypto'
import { query } from '../db/pool.js'
import { sendMail, mailerConfigured } from './mailer.js'
import { sendPush } from './pushService.js'
import { ensureOutboxColumns, SITE_URL } from './whatsappRequests.js'

const WEEKLY_DAY = 6 // Saturday
const WEEKLY_FROM_HOUR = 10
const NUDGE_FROM_HOUR = 11
const AWAY_DAYS = 14
const CHECK_MS = 30 * 60 * 1000
const EMAILS_PER_RUN = 60 // Brevo's free plan allows 300 a day
const API_BASE = (process.env.PUBLIC_API_BASE_URL || 'https://rcf-library-backend-8zsw.onrender.com').replace(/\/$/, '')
const OLD_ADDRESS = /https:\/\/rcf-library-backend(?:-[a-z0-9]+)?\.onrender\.com(?=\/api\/)/g

let ready = null
export function ensureReachTables() {
  ready ||= query(`
    CREATE TABLE IF NOT EXISTS member_messages (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      kind TEXT NOT NULL,
      channel TEXT NOT NULL,
      ref TEXT,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS member_messages_user ON member_messages (user_id, kind, sent_at DESC);
    CREATE TABLE IF NOT EXISTS password_resets (
      user_id UUID PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      sent_today INT NOT NULL DEFAULT 0,
      sent_day DATE,
      last_sent_at TIMESTAMPTZ
    );
  `).catch((err) => {
    ready = null
    throw err
  })
  return ready
}

// ---------- helpers ----------
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'friend'

function lagosNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(new Date())
  const get = (type) => parts.find((p) => p.type === type).value
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')), day }
}

// "08012345678", "+234 801 234 5678" -> "2348012345678@s.whatsapp.net", or null.
export function whatsappJid(number) {
  let digits = String(number || '').replace(/\D/g, '')
  if (digits.startsWith('0') && digits.length === 11) digits = `234${digits.slice(1)}`
  if (digits.length < 10 || digits.length > 15) return null
  return `${digits}@s.whatsapp.net`
}

// One-tap unsubscribe link that needs no sign-in.
const signFor = (userId, what) => crypto.createHmac('sha256', process.env.JWT_SECRET || 'rcf').update(`${userId}:${what}`).digest('hex').slice(0, 32)
export const checkUnsubscribe = (userId, what, sig) => {
  const good = signFor(userId, what)
  return typeof sig === 'string' && sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))
}
const unsubscribeLink = (userId) => `${API_BASE}/api/members/unsubscribe?u=${userId}&what=email&sig=${signFor(userId, 'email')}`

// Bro Paul sends it from his outbox (see GET /bot/outbox).
export async function queueWhatsapp(jid, text, kind) {
  await ensureOutboxColumns()
  await query(`INSERT INTO whatsapp_bot_outbox (group_jid, text, kind) VALUES ($1, $2, $3)`, [jid, text, kind])
}

const logSent = (userId, kind, channel, ref = null) =>
  query(`INSERT INTO member_messages (user_id, kind, channel, ref) VALUES ($1, $2, $3, $4)`, [userId, kind, channel, ref])

function emailPage({ title, intro, books = [], button = 'Open the library', footer }) {
  const cards = books
    .map((b) => {
      const cover = b.cover ? `<img src="${esc(b.cover)}" width="64" height="88" alt="" style="display:block;width:64px;height:88px;object-fit:cover;border-radius:8px;background:#eee;">` : ''
      return `<tr><td style="padding:8px 0;"><a href="${esc(b.url)}" style="text-decoration:none;color:#222;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:76px;vertical-align:top;">${cover}</td>
<td style="vertical-align:top;font-size:15px;line-height:1.4;"><strong>${esc(b.title)}</strong>${b.author ? `<br><span style="color:#777;font-size:13px;">${esc(b.author)}</span>` : ''}</td>
</tr></table></a></td></tr>`
    })
    .join('')
  return `<!doctype html>
<html><body style="margin:0;background:#0f0f10;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f0f10;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:20px;overflow:hidden;">
<tr><td style="background:#f97316;background:linear-gradient(135deg,#f97316,#f59e0b);padding:28px 24px;color:#ffffff;">
<div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;opacity:.9;">RCF MOUAU Library</div>
<h1 style="margin:8px 0 0;font-size:24px;">${esc(title)}</h1>
</td></tr>
<tr><td style="padding:24px;color:#222222;font-size:16px;line-height:1.6;">
<p style="margin:0 0 12px;">${intro}</p>
${cards ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${cards}</table>` : ''}
<p style="text-align:center;margin:24px 0;"><a href="${SITE_URL}" style="background:#f97316;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:999px;font-weight:bold;display:inline-block;">${esc(button)}</a></p>
<p style="margin:0;font-size:12px;color:#888888;">${footer}</p>
</td></tr>
</table></td></tr></table></body></html>`
}

// ---------- what to tell them ----------
async function booksSince(days, limit = 6) {
  const r = await query(
    `SELECT id, title, author, thumbnail_url FROM resources
     WHERE status = 'approved' AND created_at > now() - make_interval(days => $1)
     ORDER BY created_at DESC LIMIT $2`,
    [days, limit]
  )
  const count = await query(`SELECT count(*)::int AS n FROM resources WHERE status = 'approved' AND created_at > now() - make_interval(days => $1)`, [days])
  return {
    total: count.rows[0].n,
    books: r.rows.map((b) => ({
      title: b.title,
      author: b.author,
      url: `${SITE_URL}/library/${b.id}`,
      cover: b.thumbnail_url && API_BASE ? b.thumbnail_url.replace(OLD_ADDRESS, API_BASE) : b.thumbnail_url,
    })),
  }
}

// A few well-read books, for a week with nothing new.
async function favourites(limit = 3) {
  const r = await query(
    `SELECT id, title, author, thumbnail_url FROM resources WHERE status = 'approved'
     ORDER BY (coalesce(view_count, 0) + coalesce(download_count, 0) * 3) * random() DESC LIMIT $1`,
    [limit]
  )
  return r.rows.map((b) => ({ title: b.title, author: b.author, url: `${SITE_URL}/library/${b.id}`, cover: b.thumbnail_url && API_BASE ? b.thumbnail_url.replace(OLD_ADDRESS, API_BASE) : b.thumbnail_url }))
}

const PEOPLE = `SELECT id, name, email, whatsapp_number, coalesce(push_prefs, '{}'::jsonb) AS prefs FROM users
  WHERE is_suspended = false`

// ---------- weekly round-up ----------
async function weekly() {
  const now = lagosNow()
  if (now.day !== WEEKLY_DAY || now.hour < WEEKLY_FROM_HOUR) return
  const ref = now.date
  const { total, books } = await booksSince(7)
  const shown = books.length ? books : await favourites()
  const headline = total ? `${total} new ${total === 1 ? 'book' : 'books'} this week` : 'Something good to read this weekend'

  if (mailerConfigured()) {
    const due = await query(
      `${PEOPLE} AND email IS NOT NULL AND coalesce((push_prefs ->> 'email')::boolean, true)
       AND NOT EXISTS (SELECT 1 FROM member_messages m WHERE m.user_id = users.id AND m.kind = 'weekly' AND m.channel = 'email' AND m.ref = $1)
       LIMIT $2`,
      [ref, EMAILS_PER_RUN]
    )
    for (const u of due.rows) {
      const intro = total
        ? `Hi ${esc(firstName(u.name))}, here's what was added to the library this week. Tap any book to open it, download it once and read it anytime, even offline.`
        : `Hi ${esc(firstName(u.name))}, nothing new this week, but here are a few books other members love. Tap one to open it.`
      try {
        await sendMail({
          to: u.email,
          toName: u.name,
          subject: total ? `📚 ${headline} in the RCF library` : '📚 A good read for your weekend',
          html: emailPage({ title: headline, intro, books: shown, footer: `You get this once a week because you have an RCF MOUAU Library account. <a href="${unsubscribeLink(u.id)}" style="color:#888;">Stop these emails</a>` }),
          text: `${headline}\n\n${shown.map((b) => `• ${b.title}\n  ${b.url}`).join('\n')}\n\nOpen the library: ${SITE_URL}\nStop these emails: ${unsubscribeLink(u.id)}`,
        })
        await logSent(u.id, 'weekly', 'email', ref)
      } catch (err) {
        console.error(`Weekly email failed for ${u.id}:`, err.message)
        await logSent(u.id, 'weekly', 'email', ref).catch(() => {}) // one bad address never blocks the rest
      }
    }
  }

  // WhatsApp only when there's really something new: a DM about nothing is spam.
  if (!total) return
  const wa = await query(
    `${PEOPLE} AND coalesce(whatsapp_number, '') <> '' AND coalesce((push_prefs ->> 'whatsapp')::boolean, true)
     AND NOT EXISTS (SELECT 1 FROM member_messages m WHERE m.user_id = users.id AND m.kind = 'weekly' AND m.channel = 'whatsapp' AND m.ref = $1)`,
    [ref]
  )
  for (const u of wa.rows) {
    const jid = whatsappJid(u.whatsapp_number)
    if (!jid) {
      await logSent(u.id, 'weekly', 'whatsapp', ref)
      continue
    }
    const list = books.slice(0, 3).map((b) => `📘 *${b.title}*\n${b.url}`).join('\n\n')
    const text = `Hi ${firstName(u.name)} 👋 ${total === 1 ? 'A new book' : `${total} new books`} came into the RCF library this week:\n\n${list}${total > 3 ? `\n\n…and ${total - 3} more: ${SITE_URL}/library` : ''}\n\nHappy reading 📚\n_(Don't want these? Turn off "WhatsApp from Bro Paul" in the app: Settings > Notifications.)_`
    await queueWhatsapp(jid, text, 'member_weekly')
    await logSent(u.id, 'weekly', 'whatsapp', ref)
  }
}

// ---------- "we miss you" ----------
async function nudge() {
  if (lagosNow().hour < NUDGE_FROM_HOUR) return
  const due = await query(
    `${PEOPLE}
       AND created_at < now() - interval '3 days'
       AND coalesce(last_seen_at, last_login_at, created_at) < now() - make_interval(days => $1)
       AND NOT EXISTS (SELECT 1 FROM member_messages m WHERE m.user_id = users.id AND m.kind = 'nudge' AND m.sent_at > now() - make_interval(days => $1))
       AND NOT EXISTS (SELECT 1 FROM member_messages m WHERE m.user_id = users.id AND m.sent_at > now() - interval '2 days')
     LIMIT 30`,
    [AWAY_DAYS]
  )
  if (!due.rows.length) return
  const { total, books } = await booksSince(AWAY_DAYS, 3)
  const shown = books.length ? books : await favourites(2)
  const news = total ? `${total} new ${total === 1 ? 'book has' : 'books have'} come in since you last visited` : 'There are good books waiting for you'
  for (const u of due.rows) {
    const name = firstName(u.name)
    let channel = null
    try {
      const pushed = await sendPush({ category: 'resources', userIds: [u.id], title: `We miss you, ${name} 📚`, body: `${news}. Come and have a look!`, url: '/', tag: 'missed-you' })
      if (pushed > 0) channel = 'push'
      const jid = !channel && u.prefs.whatsapp !== false ? whatsappJid(u.whatsapp_number) : null
      if (jid) {
        await queueWhatsapp(jid, `Hi ${name} 👋 It's Bro Paul from the RCF library. We haven't seen you in a while! ${news}:\n\n${shown.map((b) => `📘 *${b.title}*\n${b.url}`).join('\n\n')}\n\nCome and read something today 😊`, 'member_nudge')
        channel = 'whatsapp'
      }
      if (!channel && mailerConfigured() && u.email && u.prefs.email !== false) {
        await sendMail({
          to: u.email,
          toName: u.name,
          subject: `We miss you, ${name} 📚`,
          html: emailPage({ title: `We miss you, ${name}!`, intro: `${esc(news)}. Here are a few to start with:`, books: shown, button: 'Come back to the library', footer: `<a href="${unsubscribeLink(u.id)}" style="color:#888;">Stop emails from RCF MOUAU Library</a>` }),
          text: `We miss you, ${name}! ${news}.\n\n${shown.map((b) => `• ${b.title}\n  ${b.url}`).join('\n')}\n\nOpen the library: ${SITE_URL}\nStop these emails: ${unsubscribeLink(u.id)}`,
        })
        channel = 'email'
      }
    } catch (err) {
      console.error(`Missed-you reminder failed for ${u.id}:`, err.message)
    }
    // Recorded even with no way to reach them, so they aren't checked daily.
    await logSent(u.id, 'nudge', channel || 'none')
  }
}

// ---------- password reset codes ----------
const CODE_MINUTES = 15
const hashCode = (userId, code) => crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex')
const maskEmail = (e) => e.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2')

// Returns { sent: ['an email to em***@gmail.com', 'WhatsApp ending 4567'] }
// or { error }. Never says more than that.
export async function sendResetCode(user) {
  await ensureReachTables()
  const today = lagosNow().date
  const row = (
    await query(
      `SELECT last_sent_at > now() - interval '1 minute' AS too_soon,
              CASE WHEN sent_day = $2::date THEN sent_today ELSE 0 END AS sent_today
       FROM password_resets WHERE user_id = $1`,
      [user.id, today]
    )
  ).rows[0]
  if (row?.too_soon) return { error: 'A code was just sent. Please wait a minute before asking again.' }
  if ((row?.sent_today || 0) >= 6) return { error: "You've asked for too many codes today. Please try again tomorrow." }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
  const jid = whatsappJid(user.whatsapp_number)
  const sent = []
  if (mailerConfigured() && user.email) {
    try {
      await sendMail({
        to: user.email,
        toName: user.name,
        subject: `${code} is your RCF Library code`,
        html: emailPage({ title: 'Reset your password', intro: `Hi ${esc(firstName(user.name))}, your code is:<br><span style="font-size:32px;font-weight:bold;letter-spacing:6px;">${code}</span><br>It works for ${CODE_MINUTES} minutes. If you didn't ask for this, ignore this email; your password stays the same.`, button: 'Open the library', footer: 'RCF MOUAU Library will never ask you for this code.' }),
        text: `Your RCF MOUAU Library code is ${code}. It works for ${CODE_MINUTES} minutes. If you didn't ask for it, ignore this email.`,
      })
      sent.push(`an email to ${maskEmail(user.email)}`)
    } catch (err) {
      console.error('Reset code email failed:', err.message)
    }
  }
  if (jid) {
    await queueWhatsapp(jid, `🔐 Your RCF library code is *${code}*\nIt works for ${CODE_MINUTES} minutes. Never share it with anyone, not even me. If you didn't ask for it, just ignore this.`, 'reset_code')
    sent.push(`WhatsApp ending ${jid.split('@')[0].slice(-4)} (from Bro Paul)`)
  }
  if (!sent.length) return { error: "We couldn't send you a code: there's no WhatsApp number on your account and email isn't set up yet. Message Bro Paul on WhatsApp and the library team will help you." }

  await query(
    `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_today, sent_day, last_sent_at)
     VALUES ($1, $2, now() + make_interval(mins => $3), 0, 1, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0,
       sent_today = CASE WHEN password_resets.sent_day = EXCLUDED.sent_day THEN password_resets.sent_today + 1 ELSE 1 END,
       sent_day = EXCLUDED.sent_day, last_sent_at = now()`,
    [user.id, hashCode(user.id, code), CODE_MINUTES, today]
  )
  return { sent }
}

// true when the code is right (and uses it up), else an error message.
export async function useResetCode(userId, code) {
  await ensureReachTables()
  const row = (await query(`SELECT code_hash, attempts, expires_at > now() AS live FROM password_resets WHERE user_id = $1`, [userId])).rows[0]
  if (!row || !row.live) return 'That code has expired. Ask for a new one.'
  if (row.attempts >= 5) return 'Too many wrong tries. Ask for a new code.'
  const given = hashCode(userId, String(code || '').replace(/\D/g, ''))
  if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(row.code_hash))) {
    await query(`UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = $1`, [userId])
    return "That code isn't right. Check it and try again."
  }
  await query(`UPDATE password_resets SET expires_at = now(), attempts = 5 WHERE user_id = $1`, [userId])
  return true
}

// ---------- start ----------
let started = false
export function startMemberReach() {
  if (started) return
  started = true
  const run = async () => {
    try {
      await ensureReachTables()
      await weekly()
      await nudge()
    } catch (err) {
      console.error('Member reminders failed:', err.message)
    }
  }
  setTimeout(run, 3 * 60 * 1000).unref?.()
  setInterval(run, CHECK_MS).unref?.()
  if (!mailerConfigured()) console.log('Member emails are off until the library Gmail is connected at /api/auth/google/connect-gmail (WhatsApp and phone reminders still run).')
}
