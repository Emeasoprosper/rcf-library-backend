// rcf-library-backend/src/services/podcastSearch.js
// Finds WHERE in an episode a search matches, not just which episode.
// Many podcasts list their topics with times in the episode notes
// ("12:30 Why we forget"). If the matching line has a time, the app can
// start playing from that moment. Otherwise we still show the bit of the
// notes that matched, so people can see why it came up.

const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" }

// Episode notes (cleaned HTML) as plain lines, keeping line breaks.
export function notesLines(html) {
  return String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] || m)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

// "1:02:03" -> 3723, "12:30" -> 750. Picks the first time on the line.
const TIME_RE = /(?:^|[\s([])((?:\d{1,2}:)?\d{1,2}:\d{2})(?=$|[\s)\]\-–—:.,])/
export function timeOnLine(line) {
  const m = TIME_RE.exec(line)
  if (!m) return null
  const parts = m[1].split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return null
  if (parts.length === 2 && parts[1] > 59) return null
  if (parts.length === 3 && (parts[1] > 59 || parts[2] > 59)) return null
  const seconds = parts.reduce((t, n) => t * 60 + n, 0)
  return { seconds, label: m[1] }
}

export function searchWords(q) {
  return String(q || '')
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}'-]/gu, ''))
    .filter((w) => w.length >= 2)
    .slice(0, 5)
}

function around(text, at, len, size = 170) {
  const start = Math.max(0, at - Math.floor((size - len) / 2))
  const end = Math.min(text.length, start + size)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

// { where: 'title' | 'notes', snippet, startAt, startLabel }
export function findMoment({ title, description }, q, durationSeconds = null) {
  const words = searchWords(q)
  const phrase = String(q || '').trim().toLowerCase()
  const lines = notesLines(description)
  const score = (line) => {
    const low = line.toLowerCase()
    if (phrase && low.includes(phrase)) return 100
    return words.filter((w) => low.includes(w)).length
  }

  // Best line in the notes: most search words, a timed line wins a tie.
  let best = null
  for (const line of lines) {
    const s = score(line)
    if (!s) continue
    const time = timeOnLine(line)
    const usable = time && (!durationSeconds || time.seconds < durationSeconds)
    const rank = s * 2 + (usable ? 1 : 0)
    if (!best || rank > best.rank) best = { line, rank, time: usable ? time : null }
  }

  const titleHit = score(String(title || '')) > 0
  if (!best) return { where: titleHit ? 'title' : 'notes', snippet: '', startAt: null, startLabel: null }

  const low = best.line.toLowerCase()
  let at = phrase ? low.indexOf(phrase) : -1
  let len = phrase.length
  if (at < 0) {
    const w = words.find((x) => low.includes(x)) || ''
    at = Math.max(0, low.indexOf(w))
    len = w.length
  }
  return {
    where: titleHit ? 'title' : 'notes',
    snippet: around(best.line, at, len),
    startAt: best.time ? best.time.seconds : null,
    startLabel: best.time ? best.time.label : null,
  }
}

// Escapes % and _ so a search for "50%" means the text "50%".
export const likeEscape = (w) => w.replace(/[\\%_]/g, (c) => `\\${c}`)
