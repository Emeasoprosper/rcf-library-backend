// services/coverGenerator.js
//
// Solves the DOCX/PPT preview problem honestly: instead of a real "page 1"
// render (which needs LibreOffice — not available on free hosting, see
// previewQueue.js notes), this generates a designed cover card from the
// resource's own metadata: title, author, and type. Similar in spirit to
// how Spotify generates default playlist art, or how a well-designed
// document management system shows a styled card instead of a broken icon.
//
// This is NOT a fake preview of the document's contents — it never claims
// to show page 1. It's a distinct, intentional design treatment, and it
// works for every file type as a fallback, not just DOCX/PPT.

import sharp from 'sharp'
import { fileURLToPath } from 'node:url'

const PALETTES = {
  book: ['#3730a3', '#6366f1'],
  past_question: ['#b45309', '#f59e0b'],
  research_paper: ['#0f766e', '#2dd4bf'],
  lecture_notes: ['#334155', '#64748b'],
  devotional: ['#9f1239', '#fb7185'],
  audio: ['#6d28d9', '#a78bfa'],
  video: ['#b91c1c', '#f87171'],
  collection: ['#0e7490', '#22d3ee'],
  other: ['#404040', '#737373'],
}

function paletteFor(slug) {
  return PALETTES[slug] || PALETTES.other
}

function escapeXml(str) {
  return String(str ?? '').replace(/[<>&'"]/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]
  ))
}

// Cheap word-wrap by estimated character count — good enough for a
// generated cover, doesn't need real font-metrics precision.
function wrapText(text, maxCharsPerLine, maxLines) {
  const words = String(text || 'Untitled').split(' ')
  const lines = []
  let current = ''
  for (const word of words) {
    const candidate = (current + ' ' + word).trim()
    if (candidate.length > maxCharsPerLine) {
      if (current) lines.push(current)
      current = word
    } else {
      current = candidate
    }
    if (lines.length === maxLines) break
  }
  if (current && lines.length < maxLines) lines.push(current)
  if (lines.length === maxLines && lines[maxLines - 1].length >= maxCharsPerLine) {
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, maxCharsPerLine - 1).trim() + '…'
  }
  return lines
}

// ---------------------------------------------------------------------
// Audio cover: a square picture for audio uploads that came with no album
// art. Deep colour picked from the title (so each talk looks different
// but the same talk always looks the same), a waveform in the middle
// (where the app puts its headphones badge), and the title and speaker
// at the bottom. Text uses bundled Inter fonts, since the server may have
// none installed, and shrinks until it fits.
// ---------------------------------------------------------------------
const FONT = (name) => fileURLToPath(new URL(`../../assets/fonts/${name}`, import.meta.url))
const INTER_BOLD = { file: FONT('Inter-Bold.ttf'), family: 'Inter Bold' }
const INTER_SEMI = { file: FONT('Inter-SemiBold.ttf'), family: 'Inter SemiBold' }

const AUDIO_PALETTES = [
  { a: '#1e1b4b', b: '#4c1d95', glow: '#8b5cf6', accent: '#c4b5fd' }, // indigo to violet
  { a: '#042f2e', b: '#0f766e', glow: '#2dd4bf', accent: '#99f6e4' }, // deep teal
  { a: '#3b0a1e', b: '#9f1239', glow: '#fb7185', accent: '#fecdd3' }, // wine
  { a: '#0b1f3a', b: '#1d4ed8', glow: '#60a5fa', accent: '#bfdbfe' }, // night blue
  { a: '#1c1917', b: '#9a3412', glow: '#fb923c', accent: '#fed7aa' }, // ember
  { a: '#052e16', b: '#15803d', glow: '#4ade80', accent: '#bbf7d0' }, // forest
]

// Makes file-name titles readable: "THIS_MYSTERY_CALLED (1).mp3" ->
// "THIS MYSTERY CALLED".
export function cleanTitle(raw) {
  return String(raw || 'Untitled')
    .replace(/\.(mp3|m4a|wav|aac|ogg|opus|flac|wma)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim() || 'Untitled'
}

function hashOf(str) {
  let h = 2166136261
  for (const c of String(str)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0
  return h
}

async function textBlock(str, { face, size, color, width, lineGap = 0 }) {
  const buf = await sharp({
    text: {
      text: `<span foreground="${color}">${escapeXml(str)}</span>`,
      fontfile: face.file, font: `${face.family} ${size}`, width, align: 'left',
      rgba: true, wrap: 'word', dpi: 72, spacing: lineGap,
    },
  }).png().toBuffer()
  const { width: w, height: h } = await sharp(buf).metadata()
  return { buf, w, h }
}

export async function generateAudioCover({ title, author }) {
  const S = 1000
  const name = cleanTitle(title)
  const seed = hashOf(name)
  const p = AUDIO_PALETTES[seed % AUDIO_PALETTES.length]
  let r = seed || 1
  const rnd = () => ((r = (Math.imul(r, 1103515245) + 12345) >>> 0) % 10000) / 10000

  // Waveform: 31 rounded bars, tallest near the middle.
  const bars = []
  const count = 31, barW = 14, gap = 12
  const total = count * barW + (count - 1) * gap
  const x0 = (S - total) / 2, mid = 400
  for (let i = 0; i < count; i++) {
    const t = Math.abs(i - (count - 1) / 2) / ((count - 1) / 2)
    const h = Math.round(30 + (1 - t * t) * 190 * (0.45 + 0.55 * rnd()))
    const hi = i % 7 === 3
    bars.push(`<rect x="${x0 + i * (barW + gap)}" y="${mid - h / 2}" width="${barW}" height="${h}" rx="${barW / 2}" fill="${hi ? p.accent : '#ffffff'}" fill-opacity="${hi ? 0.95 : 0.55 + 0.3 * (1 - t)}"/>`)
  }

  const bg = `
<svg width="${S}" height="${S}" viewBox="0 0 ${S} ${S}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${p.b}"/><stop offset="100%" stop-color="${p.a}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.78" cy="0.18" r="0.6">
      <stop offset="0%" stop-color="${p.glow}" stop-opacity="0.55"/><stop offset="100%" stop-color="${p.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="45%" stop-color="#000" stop-opacity="0"/><stop offset="100%" stop-color="#000" stop-opacity="0.45"/>
    </linearGradient>
  </defs>
  <rect width="${S}" height="${S}" fill="url(#bg)"/>
  <rect width="${S}" height="${S}" fill="url(#glow)"/>
  ${[180, 290, 400, 510].map((rad, i) => `<circle cx="${S / 2}" cy="${mid}" r="${rad}" fill="none" stroke="#ffffff" stroke-opacity="${0.09 - i * 0.018}" stroke-width="2"/>`).join('')}
  ${bars.join('')}
  <rect width="${S}" height="${S}" fill="url(#fade)"/>
  <rect x="64" y="64" width="150" height="44" rx="22" fill="#ffffff" fill-opacity="0.14"/>
  <circle cx="90" cy="86" r="6" fill="${p.accent}"/>
</svg>`.trim()

  const layers = []
  const label = await textBlock('AUDIO', { face: INTER_BOLD, size: 20, color: '#ffffff', width: 200 })
  layers.push({ input: label.buf, left: 108, top: Math.round(86 - label.h / 2) })

  // Title: shrink until it fits in 3 lines inside the bottom band.
  const width = S - 128
  const maxTitleH = 260
  let tb = null
  for (let size = 76; size >= 40; size -= 4) {
    tb = await textBlock(name, { face: INTER_BOLD, size, color: '#ffffff', width, lineGap: Math.round(size * 0.08) })
    if (tb.h <= maxTitleH && tb.h <= size * 3.6) break
  }
  const by = author ? await textBlock(cleanTitle(author), { face: INTER_SEMI, size: 32, color: '#ffffffcc', width }) : null
  const brand = await textBlock('RCF MOUAU LIBRARY', { face: INTER_SEMI, size: 18, color: '#ffffff80', width })

  const bottom = S - 64
  const brandTop = bottom - brand.h
  const byTop = by ? brandTop - 28 - by.h : brandTop
  const titleTop = Math.max(640, (by ? byTop - 20 : brandTop - 28) - Math.min(tb.h, maxTitleH))
  layers.push({ input: await sharp(tb.buf).extract({ left: 0, top: 0, width: tb.w, height: Math.min(tb.h, maxTitleH) }).png().toBuffer(), left: 64, top: titleTop })
  if (by) layers.push({ input: by.buf, left: 64, top: byTop })
  layers.push({ input: brand.buf, left: 64, top: brandTop })

  return sharp(Buffer.from(bg)).composite(layers).png().toBuffer()
}

// Returns a PNG buffer — caller is responsible for uploading it to storage.
export async function generateCoverCard({ title, author, typeSlug, typeLabel, mimeType }) {
  if (typeSlug === 'audio' || String(mimeType || '').startsWith('audio/')) {
    try {
      return await generateAudioCover({ title, author })
    } catch (err) {
      console.warn('Audio cover fell back to the plain card:', err.message)
    }
  }
  const [c1, c2] = paletteFor(typeSlug)
  const lines = wrapText(title, 18, 4)
  const monogram = String(title || '?').trim().charAt(0).toUpperCase() || '?'
  const titleBlockTop = 560

  const svg = `
<svg width="600" height="800" viewBox="0 0 600 800" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${c1}" />
      <stop offset="100%" stop-color="${c2}" />
    </linearGradient>
    <pattern id="stripes" width="40" height="40" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
      <line x1="0" y1="0" x2="0" y2="40" stroke="white" stroke-opacity="0.06" stroke-width="12" />
    </pattern>
  </defs>

  <rect width="600" height="800" fill="url(#bg)" />
  <rect width="600" height="800" fill="url(#stripes)" />

  <circle cx="64" cy="64" r="28" fill="white" fill-opacity="0.15" stroke="white" stroke-opacity="0.4" stroke-width="1.5" />
  <text x="64" y="73" font-family="Arial, sans-serif" font-size="26" font-weight="700" fill="white" text-anchor="middle">${escapeXml(monogram)}</text>

  <rect x="${560 - (String(typeLabel || '').length * 8 + 40)}" y="40" width="${String(typeLabel || '').length * 8 + 40}" height="32" rx="16" fill="white" fill-opacity="0.15" />
  <text x="540" y="61" font-family="Arial, sans-serif" font-size="12" font-weight="700" fill="white" text-anchor="end" letter-spacing="1">${escapeXml((typeLabel || '').toUpperCase())}</text>

  <text x="48" y="${titleBlockTop}" font-family="Arial, sans-serif" font-size="40" font-weight="800" fill="white">
    ${lines.map((line, i) => `<tspan x="48" dy="${i === 0 ? 0 : 46}">${escapeXml(line)}</tspan>`).join('')}
  </text>

  ${author ? `<text x="48" y="${titleBlockTop + lines.length * 46 + 36}" font-family="Arial, sans-serif" font-size="18" fill="white" fill-opacity="0.85">${escapeXml(author)}</text>` : ''}

  <text x="48" y="756" font-family="Arial, sans-serif" font-size="12" fill="white" fill-opacity="0.55" letter-spacing="1">RCF MOUAU LIBRARY</text>
</svg>`.trim()

  return sharp(Buffer.from(svg)).png().toBuffer()
}
