// rcf-library-backend/src/services/podcasts.js
// Podcast shows and episodes (sql/2026-12-29_podcasts.sql).
//  - RSS shows are read from the podcast's own feed on our server, and the
//    audio plays straight from the podcast's own server (never copied to
//    Drive, never passed through Render). They are stream-only.
//  - Our own shows hold library audio files uploaded through the normal
//    upload flow; those play (and download for offline) like any library audio.
//  - An episode is only shown if it can play over https.
//  - Render sleeps, so there is no timer: a feed older than 6 hours is
//    refreshed when someone opens the show, and admins have a Refresh button.
import { pool, query } from '../db/pool.js'
import { fetchFeed, plainText } from './podcastFeed.js'
import { probeAudio, safeFetch, SafeFetchError, checkUrl } from './safeFetch.js'

// The three we started with. Used until sql/2026-12-30_podcast_categories.sql
// has been run; after that the list lives in podcast_categories and admins
// can add their own.
export const DEFAULT_CATEGORIES = [
  { id: 'academics', label: 'Academics', icon: 'school', sort_order: 10 },
  { id: 'tutorials', label: 'Tutorials', icon: 'lightbulb', sort_order: 20 },
  { id: 'sermons', label: 'Sermons', icon: 'church', sort_order: 30 },
]
export const CATEGORIES = DEFAULT_CATEGORIES.map((c) => c.id) // kept for older imports

let catCache = null
let catCacheAt = 0
export function forgetCategories() { catCache = null }

export async function categoriesTableReady() {
  const r = await query(`SELECT to_regclass('public.podcast_categories') IS NOT NULL AS ok`)
  return r.rows[0].ok
}

// [{ id, label, icon, sort_order }], cached for a minute.
export async function listCategories() {
  if (catCache && Date.now() - catCacheAt < 60 * 1000) return catCache
  let rows = DEFAULT_CATEGORIES
  try {
    if (await categoriesTableReady()) {
      const r = await query(`SELECT id, label, icon, sort_order FROM podcast_categories ORDER BY sort_order, label`)
      rows = r.rows
    }
  } catch {
    rows = DEFAULT_CATEGORIES
  }
  catCache = rows
  catCacheAt = Date.now()
  return rows
}

export async function isCategory(id) {
  if (!id) return false
  return (await listCategories()).some((c) => c.id === id)
}

export async function assertCategory(id) {
  if (!(await isCategory(id))) throw httpError(400, 'Choose a category')
}

const STALE_MS = 6 * 60 * 60 * 1000
const RETRY_FAILED_MS = 30 * 60 * 1000
const MAX_HTTP_HOSTS_TO_TEST = 5

export function httpError(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

// ---------- is the database ready? ----------
let ready = null
export async function podcastTablesReady() {
  if (ready) return true
  const r = await query(
    `SELECT to_regclass('public.podcast_shows') IS NOT NULL AND to_regclass('public.podcast_episodes') IS NOT NULL
        AND to_regclass('public.podcast_follows') IS NOT NULL AND to_regclass('public.podcast_progress') IS NOT NULL AS ok`
  )
  ready = r.rows[0].ok ? true : null
  return Boolean(ready)
}

// Starter shows already added keep the old note wording: swap it for the new
// one, only where an admin hasn't changed the note. Safe to run every start.
export async function syncStarterNotes() {
  if (!(await podcastTablesReady())) return
  const { STARTER_PODCASTS } = await import('../data/starterPodcasts.js')
  for (const s of STARTER_PODCASTS) {
    if (!s.oldNote) continue
    await query(`UPDATE podcast_shows SET admin_note = $1 WHERE rss_url = $2 AND admin_note = $3`, [s.adminNote, s.feedUrl, s.oldNote])
  }
}

// ---------- https only ----------
// https audio: fine. http audio: try the same address over https (tested once
// per host); if that answers with audio, use it, otherwise the episode is
// kept but never shown.
async function makePlayable(episodes) {
  const hostOk = new Map()
  for (const e of episodes) {
    e.playable = true
    e.unplayableReason = null
    if (e.audioUrl.startsWith('https://')) continue
    if (!e.audioUrl.startsWith('http://')) {
      e.playable = false
      e.unplayableReason = 'Not a web address'
      continue
    }
    const httpsUrl = `https://${e.audioUrl.slice('http://'.length)}`
    let host
    try {
      host = new URL(httpsUrl).host
    } catch {
      e.playable = false
      e.unplayableReason = 'Bad audio address'
      continue
    }
    if (!hostOk.has(host)) {
      hostOk.set(host, hostOk.size < MAX_HTTP_HOSTS_TO_TEST ? (await probeAudio(httpsUrl)).ok : false)
    }
    if (hostOk.get(host)) {
      e.audioUrl = httpsUrl
    } else {
      e.playable = false
      e.unplayableReason = 'Only available over insecure http, which the app cannot play'
    }
  }
  return episodes
}

// ---------- preview (nothing saved) ----------
export async function previewFeed(url) {
  checkUrl(url)
  const feed = await fetchFeed(url)
  await makePlayable(feed.episodes)
  const playable = feed.episodes.filter((e) => e.playable)
  const newest = playable[0] || null
  const test = newest ? await probeAudio(newest.audioUrl) : { ok: false, error: 'No playable episodes' }
  const existing = await query(`SELECT id, title, status FROM podcast_shows WHERE rss_url = $1`, [url.trim()])
  const warnings = []
  if (!feed.show.artworkUrl) warnings.push('The feed has no artwork. The app will show a coloured tile with initials.')
  if (feed.episodes.length > playable.length) warnings.push(`${feed.episodes.length - playable.length} episode(s) only play over insecure http and will be hidden.`)
  if (playable.some((e) => !e.durationSeconds)) warnings.push('Some episodes have no length in the feed. The player finds it when they play.')
  if (!test.ok && newest) warnings.push(`The newest episode did not answer a test request (${test.error || `status ${test.status}`}). Try the test play button.`)
  return {
    show: { ...feed.show, rssUrl: url.trim() },
    episodeCount: playable.length,
    hiddenCount: feed.episodes.length - playable.length,
    latestEpisodeAt: newest?.publishedAt || null,
    testResult: newest ? { ok: test.ok, detail: test.ok ? 'Newest episode answered with audio over https' : test.error || `status ${test.status}` } : null,
    sampleEpisodes: playable.slice(0, 5).map((e) => ({
      title: e.title, audioUrl: e.audioUrl, durationSeconds: e.durationSeconds, publishedAt: e.publishedAt, artworkUrl: e.artworkUrl,
    })),
    alreadyAdded: existing.rows[0] || null,
    warnings,
  }
}

// ---------- saving episodes ----------
async function saveEpisodes(client, showId, episodes) {
  if (!episodes.length) return
  const rows = episodes.map((e) => ({
    guid: e.guid, title: e.title, description: e.description || '', artwork_url: e.artworkUrl || null,
    audio_url: e.audioUrl, audio_type: e.audioType || null, audio_bytes: e.audioBytes || null,
    duration_seconds: e.durationSeconds || null, published_at: e.publishedAt || null,
    season: e.season ?? null, episode_number: e.episodeNumber ?? null,
    playable: Boolean(e.playable), unplayable_reason: e.unplayableReason || null,
  }))
  // One statement for the whole list; an episode already saved is updated,
  // never duplicated (unique on show + guid).
  await client.query(
    `INSERT INTO podcast_episodes (show_id, guid, title, description, artwork_url, audio_url, audio_type, audio_bytes,
                                   duration_seconds, published_at, season, episode_number, playable, unplayable_reason)
     SELECT $1, x.guid, x.title, x.description, x.artwork_url, x.audio_url, x.audio_type, x.audio_bytes,
            x.duration_seconds, x.published_at, x.season, x.episode_number, x.playable, x.unplayable_reason
     FROM json_to_recordset($2::json) AS x(guid text, title text, description text, artwork_url text, audio_url text,
          audio_type text, audio_bytes bigint, duration_seconds int, published_at timestamptz, season int,
          episode_number int, playable boolean, unplayable_reason text)
     ON CONFLICT (show_id, guid) DO UPDATE SET
       title = EXCLUDED.title, description = EXCLUDED.description, artwork_url = EXCLUDED.artwork_url,
       audio_url = EXCLUDED.audio_url, audio_type = EXCLUDED.audio_type, audio_bytes = EXCLUDED.audio_bytes,
       duration_seconds = COALESCE(EXCLUDED.duration_seconds, podcast_episodes.duration_seconds),
       published_at = COALESCE(EXCLUDED.published_at, podcast_episodes.published_at),
       season = EXCLUDED.season, episode_number = EXCLUDED.episode_number,
       playable = EXCLUDED.playable, unplayable_reason = EXCLUDED.unplayable_reason, updated_at = now()`,
    [showId, JSON.stringify(rows)]
  )
}

export async function updateCounts(db, showId) {
  await db.query(
    `UPDATE podcast_shows s SET
       episode_count = (SELECT COUNT(*)::int FROM podcast_episodes e WHERE e.show_id = s.id AND e.playable),
       latest_episode_at = (SELECT MAX(published_at) FROM podcast_episodes e WHERE e.show_id = s.id AND e.playable),
       updated_at = now()
     WHERE s.id = $1`,
    [showId]
  )
}

// ---------- adding shows ----------
export async function createRssShow({ url, category, status = 'pending', addedBy, itunesId = null, adminNote = '' }) {
  await assertCategory(category)
  const rssUrl = checkUrl(url).toString()
  const dupe = await query(
    `SELECT id, title FROM podcast_shows WHERE rss_url = $1 OR rss_url = $2 OR ($3::bigint IS NOT NULL AND itunes_id = $3::bigint)`,
    [rssUrl, String(url).trim(), itunesId]
  )
  if (dupe.rows.length) throw httpError(409, `"${dupe.rows[0].title}" is already in the podcasts.`)

  const feed = await fetchFeed(rssUrl)
  await makePlayable(feed.episodes)
  const playable = feed.episodes.filter((e) => e.playable).length
  if (status === 'published' && playable === 0) throw httpError(422, 'This feed has no episodes that play over https, so it cannot be published.')
  if (!feed.show.title) throw httpError(422, 'The feed has no title.')

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const show = await client.query(
      `INSERT INTO podcast_shows (title, description, description_text, artwork_url, owner_name, website_url, rss_url, itunes_id,
                                  category, source_type, status, admin_note, added_by, last_refreshed_at, feed_etag, feed_last_modified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'rss', $10, $11, $12, now(), $13, $14) RETURNING id`,
      [
        feed.show.title, feed.show.description, feed.show.descriptionText, feed.show.artworkUrl, feed.show.ownerName,
        feed.show.websiteUrl, rssUrl, itunesId, category, status, String(adminNote || '').slice(0, 300), addedBy,
        feed.etag, feed.lastModified,
      ]
    )
    const id = show.rows[0].id
    await saveEpisodes(client, id, feed.episodes)
    await updateCounts(client, id)
    await client.query('COMMIT')
    return id
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    if (err.code === '23505') throw httpError(409, 'This podcast is already in the list.')
    throw err
  } finally {
    client.release()
  }
}

export async function createUploadShow({ title, description = '', ownerName = '', category, addedBy }) {
  await assertCategory(category)
  const cleanTitle = String(title || '').trim().slice(0, 200)
  if (!cleanTitle) throw httpError(400, 'Give the show a title')
  const desc = String(description || '').trim().slice(0, 5000)
  const r = await query(
    `INSERT INTO podcast_shows (title, description, description_text, owner_name, category, source_type, status, added_by)
     VALUES ($1, $2, $3, $4, $5, 'upload', 'pending', $6) RETURNING id`,
    // Plain text typed by an admin: shown as text, so no HTML is kept.
    [cleanTitle, '', plainText(desc, 1000), String(ownerName || '').trim().slice(0, 200), category, addedBy]
  )
  return r.rows[0].id
}

// Our own episode = an approved library audio file (uploaded the normal way).
export async function addUploadEpisode(showId, { resourceId, title, description = '' }) {
  const show = await query(`SELECT source_type FROM podcast_shows WHERE id = $1`, [showId])
  if (!show.rows.length) throw httpError(404, 'Show not found')
  if (show.rows[0].source_type !== 'upload') throw httpError(400, 'Episodes of an RSS show come from its feed.')
  const res = await query(
    `SELECT r.id, r.title, r.description, r.duration_seconds, r.created_at, r.file_type
     FROM resources r JOIN resource_types rt ON rt.id = r.resource_type_id
     WHERE r.id = $1 AND r.status = 'approved'`,
    [resourceId]
  )
  const file = res.rows[0]
  if (!file) throw httpError(404, 'That audio is not in the library (or is not approved yet).')
  if (!String(file.file_type || '').startsWith('audio/')) throw httpError(400, 'That file is not audio.')
  const r = await query(
    `INSERT INTO podcast_episodes (show_id, guid, title, description, resource_id, duration_seconds, published_at, playable)
     VALUES ($1, $2, $3, $4, $5, $6, now(), true)
     ON CONFLICT (show_id, guid) DO NOTHING RETURNING id`,
    [
      showId, `resource:${file.id}`, String(title || file.title).trim().slice(0, 300),
      plainText(description || file.description || '', 5000), file.id, file.duration_seconds || null,
    ]
  )
  if (!r.rows.length) throw httpError(409, 'That audio is already an episode of this show.')
  await updateCounts({ query }, showId)
  return r.rows[0].id
}

// ---------- refreshing ----------
const inFlight = new Map()

export function refreshShow(showId, { force = false } = {}) {
  if (inFlight.has(showId)) return inFlight.get(showId)
  const job = doRefresh(showId, force).finally(() => inFlight.delete(showId))
  inFlight.set(showId, job)
  return job
}

async function doRefresh(showId, force) {
  const r = await query(`SELECT * FROM podcast_shows WHERE id = $1`, [showId])
  const show = r.rows[0]
  if (!show) throw httpError(404, 'Show not found')
  if (show.source_type !== 'rss') {
    await updateCounts({ query }, showId)
    return { changed: false }
  }
  let feed
  try {
    feed = await fetchFeed(show.rss_url, force ? {} : { etag: show.feed_etag, lastModified: show.feed_last_modified })
  } catch (err) {
    await query(`UPDATE podcast_shows SET last_refreshed_at = now(), refresh_error = $2 WHERE id = $1`, [showId, String(err.message).slice(0, 300)])
    throw err instanceof SafeFetchError ? err : httpError(422, err.message)
  }
  if (feed.notModified) {
    await query(`UPDATE podcast_shows SET last_refreshed_at = now(), refresh_error = NULL WHERE id = $1`, [showId])
    return { changed: false }
  }
  await makePlayable(feed.episodes)
  const keep = new Set(show.edited_fields || [])
  const pick = (field, value, current) => (keep.has(field) || value == null || value === '' ? current : value)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `UPDATE podcast_shows SET title = $2, description = $3, description_text = $4, artwork_url = $5, owner_name = $6,
         website_url = $7, last_refreshed_at = now(), refresh_error = NULL, feed_etag = $8, feed_last_modified = $9
       WHERE id = $1`,
      [
        showId,
        pick('title', feed.show.title, show.title),
        pick('description', feed.show.description, show.description),
        pick('description', feed.show.descriptionText, show.description_text),
        pick('artwork_url', feed.show.artworkUrl, show.artwork_url),
        pick('owner_name', feed.show.ownerName, show.owner_name),
        feed.show.websiteUrl || show.website_url,
        feed.etag, feed.lastModified,
      ]
    )
    await saveEpisodes(client, showId, feed.episodes)
    await updateCounts(client, showId)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  return { changed: true }
}

// Called when someone opens a show: refresh in the background if it's old.
export function refreshIfStale(show) {
  if (show.source_type !== 'rss') return false
  const last = show.last_refreshed_at ? new Date(show.last_refreshed_at).getTime() : 0
  const wait = show.refresh_error ? RETRY_FAILED_MS : STALE_MS
  if (Date.now() - last < wait) return false
  refreshShow(show.id).catch((err) => console.warn(`Podcast refresh "${show.title}":`, err.message))
  return true
}

// ---------- Spotify link -> the same show with a public feed ----------
// Spotify doesn't give out podcast feeds, so a Spotify show can't be played
// here directly. Most shows are also on Apple Podcasts with a public RSS
// feed: we read the show's name and host from its public Spotify page and
// look for that show on iTunes. verdict: 'found' (the same show, ready to
// add), 'maybe' (similar names only, check by hand) or 'spotify_only'.
const SPOTIFY_SHOW = /^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?(show|episode)\/([A-Za-z0-9]{22})/i
const SPOTIFY_URI = /^spotify:(show|episode):([A-Za-z0-9]{22})$/i

export function isSpotifyLink(text) {
  const t = String(text || '').trim()
  return SPOTIFY_SHOW.test(t) || SPOTIFY_URI.test(t)
}

const htmlDecode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
const meta = (html, prop) => {
  const m = html.match(new RegExp(`<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`, 'i'))
  return m ? htmlDecode(m[1]).trim() : ''
}
const simple = (s) =>
  String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(the|podcast|official|show)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

export async function spotifyLookup(link) {
  const t = String(link || '').trim()
  const m = t.match(SPOTIFY_SHOW) || t.match(SPOTIFY_URI)
  if (!m) throw httpError(400, 'That is not a Spotify show link. It should look like https://open.spotify.com/show/…')
  if (m[1].toLowerCase() === 'episode') {
    throw httpError(400, 'That is a link to one episode. On Spotify, open the show itself, tap Share, copy the link and paste that here.')
  }
  const url = `https://open.spotify.com/show/${m[2]}`
  const page = await safeFetch(url, { maxBytes: 300 * 1024, truncate: true, timeoutMs: 12000, headers: { Accept: 'text/html' } })
  if (page.status === 404 || page.status === 403) throw httpError(404, 'Spotify says this show does not exist. Check the link.')
  if (page.status !== 200) throw new SafeFetchError('Spotify is not answering right now. Try again in a minute.')
  const html = page.buffer.toString('utf8')
  const title = meta(html, 'og:title')
  if (!title) throw new SafeFetchError('Could not read the show name from Spotify. Try searching for it by name instead.')
  // "Podcast · Host name · description"
  const parts = meta(html, 'og:description').split(' · ')
  const host = parts[0] === 'Podcast' && parts[1] ? parts[1] : ''
  const spotify = { url, title, host, artworkUrl: meta(html, 'og:image') || null }

  const seen = new Set()
  const found = []
  for (const term of [title, host ? `${title} ${host}` : null].filter(Boolean)) {
    for (const item of await searchItunes(term)) {
      if (seen.has(item.itunesId)) continue
      seen.add(item.itunesId)
      found.push(item)
    }
  }
  const want = simple(title)
  const wantHost = simple(host)
  const scored = found.map((i) => {
    const name = simple(i.title)
    const sameName = name === want || (want.length > 5 && (name.includes(want) || want.includes(name)))
    const sameHost = Boolean(wantHost) && simple(i.owner).includes(wantHost.split(' ')[0])
    return { ...i, match: sameName && (sameHost || !wantHost) ? 'same' : sameName || sameHost ? 'maybe' : null }
  }).filter((i) => i.match)
  scored.sort((a, b) => (a.match === 'same' ? 0 : 1) - (b.match === 'same' ? 0 : 1))
  const verdict = scored.some((i) => i.match === 'same') ? 'found' : scored.length ? 'maybe' : 'spotify_only'
  return { spotify, verdict, items: scored.slice(0, 6) }
}

// ---------- Apple iTunes search (free, no key) ----------
export async function searchItunes(term) {
  const raw = String(term || '').trim()
  // An Apple Podcasts link (podcasts.apple.com/…/id1028908750): that one show.
  const appleId = /podcasts\.apple\.com\/.*\bid(\d{5,12})/i.exec(raw)?.[1]
  const q = raw.slice(0, 100)
  if (!appleId && q.length < 2) return []
  const res = await safeFetch(
    appleId
      ? `https://itunes.apple.com/lookup?entity=podcast&id=${appleId}`
      : `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=20&term=${encodeURIComponent(q)}`,
    { maxBytes: 2 * 1024 * 1024, timeoutMs: 12000 }
  )
  if (res.status !== 200) throw new SafeFetchError('The iTunes search is not answering right now.')
  let data
  try {
    data = JSON.parse(res.buffer.toString('utf8'))
  } catch {
    throw new SafeFetchError('The iTunes search returned something unreadable.')
  }
  const items = (data.results || [])
    .filter((x) => x.feedUrl)
    .map((x) => ({
      itunesId: x.collectionId,
      title: x.collectionName,
      owner: x.artistName,
      feedUrl: x.feedUrl,
      artworkUrl: x.artworkUrl600 || x.artworkUrl100 || null,
      genre: x.primaryGenreName || null,
      episodeCount: x.trackCount || null,
      latestEpisodeAt: x.releaseDate || null,
      country: x.country || null,
    }))
  if (!items.length) return []
  const added = await query(
    `SELECT id, rss_url, itunes_id, status FROM podcast_shows WHERE rss_url = ANY($1::text[]) OR itunes_id = ANY($2::bigint[])`,
    [items.map((i) => i.feedUrl), items.map((i) => i.itunesId)]
  )
  return items.map((i) => {
    const hit = added.rows.find((a) => a.rss_url === i.feedUrl || Number(a.itunes_id) === Number(i.itunesId))
    return { ...i, alreadyAdded: hit ? { id: hit.id, status: hit.status } : null }
  })
}
