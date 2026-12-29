// rcf-library-backend/src/services/podcastFeed.js
// Reads a podcast's RSS feed (fetched with safeFetch) into a show and its
// episodes. Descriptions are cleaned to a few safe tags. Missing artwork,
// missing duration and odd dates are handled; anything that isn't audio is
// skipped.
import crypto from 'node:crypto'
import { XMLParser } from 'fast-xml-parser'
import sanitizeHtml from 'sanitize-html'
import { safeFetch, SafeFetchError } from './safeFetch.js'

export const MAX_FEED_BYTES = 12 * 1024 * 1024
export const MAX_EPISODES = 300
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|#|$)/i

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ['item', 'enclosure', 'itunes:category', 'link'].includes(name),
})

// ---------- cleaning ----------
export function cleanHtml(html) {
  return sanitizeHtml(String(html || '').slice(0, 40000), {
    allowedTags: ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'a', 'ul', 'ol', 'li', 'blockquote'],
    allowedAttributes: { a: ['href', 'target', 'rel'] }, // target/rel are always set by the transform below
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer nofollow' }),
      h1: 'p', h2: 'p', h3: 'p', h4: 'p', div: 'p',
    },
    allowedSchemesAppliedToAttributes: ['href'],
  })
    .replace(/(<p>\s*<\/p>|(<br\s*\/?>\s*){3,})/g, '')
    .trim()
    .slice(0, 20000)
}

export function plainText(html, max = 600) {
  const text = sanitizeHtml(String(html || ''), { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

const text = (v) => {
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim()
  if (Array.isArray(v)) return text(v[0])
  if (typeof v === 'object') return text(v['#text'] ?? v['@_href'] ?? '')
  return ''
}

// http image addresses are upgraded to https (most image hosts serve both;
// the site shows a fallback picture if one doesn't).
export function httpsImage(raw) {
  const s = text(raw)
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol === 'http:') u.protocol = 'https:'
    return u.protocol === 'https:' ? u.toString().slice(0, 1000) : null
  } catch {
    return null
  }
}

// "1:02:03", "62:03", "3723", "3723.5" -> seconds; nonsense -> null.
export function parseDuration(raw) {
  const s = text(raw)
  if (!s) return null
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Math.round(Number(s))
    return n > 0 && n < 60 * 60 * 24 ? n : null
  }
  const parts = s.split(':').map((p) => Number(p))
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return null
  const n = parts.reduce((acc, p) => acc * 60 + p, 0)
  return n > 0 && n < 60 * 60 * 24 ? Math.round(n) : null
}

function parseDate(raw) {
  const s = text(raw)
  if (!s) return null
  const t = Date.parse(s)
  if (!Number.isFinite(t)) return null
  // A date far in the future is a typo in the feed: ignore it.
  return t > Date.now() + 2 * 24 * 3600e3 ? null : new Date(t).toISOString()
}

const intOrNull = (v) => {
  const n = Number(text(v))
  return Number.isInteger(n) && n >= 0 && n < 100000 ? n : null
}

// ---------- reading a feed ----------
export function parseFeed(xml) {
  // No DOCTYPE: it is the door to "entity" tricks, and feeds never need it.
  const body = String(xml).replace(/<!DOCTYPE[\s\S]*?(\[[\s\S]*?\])?\s*>/i, '')
  let doc
  try {
    doc = parser.parse(body)
  } catch {
    throw new SafeFetchError('That address does not contain a readable podcast feed.')
  }
  const channel = doc?.rss?.channel
  if (!channel || typeof channel !== 'object') throw new SafeFetchError('That address is not a podcast RSS feed.')

  const showArtwork = httpsImage(channel['itunes:image']?.['@_href']) || httpsImage(channel.image?.url)
  const showDescription = text(channel['itunes:summary']) || text(channel.description) || text(channel['content:encoded'])
  const owner =
    text(channel['itunes:author']) || text(channel['itunes:owner']?.['itunes:name']) || text(channel.managingEditor).replace(/\S+@\S+\s*/, '').replace(/[()]/g, '').trim()
  const link = (channel.link || []).map(text).find((l) => /^https?:\/\//i.test(l)) || null

  const items = Array.isArray(channel.item) ? channel.item : []
  const episodes = []
  for (const item of items) {
    const enclosure = (item.enclosure || []).find((e) => {
      const type = String(e?.['@_type'] || '').toLowerCase()
      const url = String(e?.['@_url'] || '')
      return url && (type.startsWith('audio/') || (!type.startsWith('video/') && AUDIO_EXT.test(url)))
    })
    if (!enclosure) continue // video-only or no file: skipped
    const audioUrl = String(enclosure['@_url']).trim()
    const title = text(item.title) || text(item['itunes:title'])
    if (!title) continue
    const published = parseDate(item.pubDate)
    const guid = (text(item.guid) || audioUrl || `${title}|${published}`).slice(0, 500)
    const rawDescription = text(item['content:encoded']) || text(item.description) || text(item['itunes:summary'])
    episodes.push({
      guid: guid.length > 200 ? crypto.createHash('sha1').update(guid).digest('hex') : guid,
      title: title.slice(0, 300),
      description: cleanHtml(rawDescription),
      artworkUrl: httpsImage(item['itunes:image']?.['@_href']),
      audioUrl,
      audioType: String(enclosure['@_type'] || '').slice(0, 60) || null,
      audioBytes: Number(enclosure['@_length']) > 0 ? Math.min(Math.round(Number(enclosure['@_length'])), 2 ** 40) : null,
      durationSeconds: parseDuration(item['itunes:duration']),
      publishedAt: published,
      season: intOrNull(item['itunes:season']),
      episodeNumber: intOrNull(item['itunes:episode']),
    })
  }
  // Newest first, at most MAX_EPISODES, no repeated guids.
  const seen = new Set()
  const unique = episodes
    .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
    .filter((e) => (seen.has(e.guid) ? false : seen.add(e.guid)))
    .slice(0, MAX_EPISODES)

  return {
    show: {
      title: text(channel.title).slice(0, 200) || text(channel['itunes:title']).slice(0, 200),
      description: cleanHtml(showDescription),
      descriptionText: plainText(showDescription, 1000),
      artworkUrl: showArtwork,
      ownerName: owner.slice(0, 200),
      websiteUrl: link,
    },
    episodes: unique,
  }
}

// Fetches and reads a feed. etag / lastModified make a refresh cheap: the
// podcast's server answers "nothing changed" (304) without sending the feed.
export async function fetchFeed(url, { etag = null, lastModified = null } = {}) {
  const headers = { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5' }
  if (etag) headers['If-None-Match'] = etag
  if (lastModified) headers['If-Modified-Since'] = lastModified
  const res = await safeFetch(url, { headers, maxBytes: MAX_FEED_BYTES, timeoutMs: 20000 })
  if (res.status === 304) return { notModified: true, finalUrl: res.url }
  if (res.status !== 200) throw new SafeFetchError(`The feed answered with error ${res.status}.`)
  const parsed = parseFeed(res.buffer.toString('utf8'))
  return {
    ...parsed,
    finalUrl: res.url,
    etag: res.headers.etag || null,
    lastModified: res.headers['last-modified'] || null,
  }
}
