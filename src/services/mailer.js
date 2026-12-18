// RCFMOUAULIBRARYreact/rcf-library-backend/src/services/mailer.js
// Sends email over HTTPS only (Render's free plan blocks SMTP ports), in one
// of two ways:
//  1. Gmail (free, no card): the library's Gmail is connected once by opening
//     /api/auth/google/connect-gmail and tapping Allow. Google gives a
//     long-lived token, saved in the database, and mail goes out through the
//     Gmail API as that Gmail. Up to about 500 emails a day.
//  2. Brevo, if BREVO_API_KEY and MAIL_FROM_EMAIL are set.
// No passwords are stored anywhere.
import { OAuth2Client } from 'google-auth-library'
import { query } from '../db/pool.js'

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email'
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
const FROM_NAME = () => process.env.MAIL_FROM_NAME || 'RCF MOUAU Library'

const brevoReady = () => Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL)

// ---------- Gmail connection ----------
let gmail = null // { email, client } once connected
let tableReady = null
const ensureGmailTable = () =>
  (tableReady ||= query(`CREATE TABLE IF NOT EXISTS google_gmail_auth (
      id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      refresh_token TEXT NOT NULL,
      email TEXT NOT NULL,
      connected_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`).catch((err) => {
    tableReady = null
    throw err
  }))

const oauthClient = () =>
  new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI)

function useGmail(refreshToken, email) {
  const client = oauthClient()
  client.setCredentials({ refresh_token: refreshToken })
  gmail = { email, client }
}

// Called once at start-up so mailerConfigured() knows about a saved Gmail.
export async function loadGmailConnection() {
  try {
    await ensureGmailTable()
    const row = (await query('SELECT refresh_token, email FROM google_gmail_auth WHERE id = 1')).rows[0]
    if (row) {
      useGmail(row.refresh_token, row.email)
      console.log(`Email is on: sending as ${row.email} through Gmail.`)
    }
  } catch (err) {
    console.error('Could not load the Gmail connection:', err.message)
  }
}

export function gmailConsentUrl() {
  return oauthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    state: 'gmail',
    scope: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.send'],
  })
}

// Only the library's own Gmail (MAIL_FROM_EMAIL) or an admin email may be
// connected, so nobody else can take over the sending address.
export async function saveGmailConnection(code) {
  const client = oauthClient()
  const { tokens } = await client.getToken(code)
  if (!tokens.refresh_token) {
    throw new Error('Google did not give a long-lived token. Remove "RCF" access at https://myaccount.google.com/permissions, then open the connect link again.')
  }
  const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: process.env.GOOGLE_CLIENT_ID })
  const email = String(ticket.getPayload()?.email || '').toLowerCase()
  const allowed = [process.env.MAIL_FROM_EMAIL, ...(process.env.ADMIN_EMAILS || '').split(',')]
    .map((e) => String(e || '').trim().toLowerCase())
    .filter(Boolean)
  if (!email || !allowed.includes(email)) {
    throw new Error(`${email || 'That account'} is not allowed to send the library's emails. Put the library Gmail in MAIL_FROM_EMAIL on Render first, then try again with that Gmail.`)
  }
  await ensureGmailTable()
  await query(
    `INSERT INTO google_gmail_auth (id, refresh_token, email, connected_at) VALUES (1, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET refresh_token = $1, email = $2, connected_at = now()`,
    [tokens.refresh_token, email]
  )
  useGmail(tokens.refresh_token, email)
  return email
}

// RFC 2047 for non-English characters and emoji in names and subjects.
const word = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`)

async function sendWithGmail({ to, toName, subject, html, text }) {
  const { token } = await gmail.client.getAccessToken()
  const boundary = `rcf_${Date.now().toString(36)}`
  const mime = [
    `From: ${word(FROM_NAME())} <${gmail.email}>`,
    `To: ${toName ? `${word(String(toName).replace(/[\r\n"<>]/g, ''))} ` : ''}<${to}>`,
    `Subject: ${word(String(subject).replace(/[\r\n]/g, ' '))}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text || '').toString('base64'),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(html || '').toString('base64'),
    `--${boundary}--`,
  ].join('\r\n')

  const response = await fetch(GMAIL_SEND_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`Gmail ${response.status}: ${body.slice(0, 200)}`)
  }
}

async function sendWithBrevo({ to, toName, subject, html, text }) {
  const response = await fetch(BREVO_URL, {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: process.env.MAIL_FROM_EMAIL, name: FROM_NAME() },
      to: [{ email: to, ...(toName ? { name: toName } : {}) }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`Brevo ${response.status}: ${body.slice(0, 200)}`)
  }
}

export function mailerConfigured() {
  return Boolean(gmail) || brevoReady()
}

export async function sendMail(mail) {
  if (gmail) return sendWithGmail(mail)
  if (brevoReady()) return sendWithBrevo(mail)
  throw new Error('Email is not set up yet. Connect the library Gmail at /api/auth/google/connect-gmail.')
}
