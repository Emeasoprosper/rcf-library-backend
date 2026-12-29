// rcf-library-backend/src/services/questionBank.js
// The shared question bank (sql/2026-12-22_study_phase1b_question_bank.sql).
//  - Questions are checked once against the text of their library file and
//    saved, then reused by every student, so the AI is only asked when the
//    bank runs short.
//  - Real past questions are pulled out of past-question files (once per
//    file, slowly, inside the daily AI limit) and labelled 'past'.
//  - A question is only kept if the words it rests on are really in the file.
import crypto from 'node:crypto'
import { query } from '../db/pool.js'
import { getResourcePages } from './textExtraction.js'
import { AiError, aiPausedUntil, countAiUse, fenceMaterial, geminiJson } from './studyAi.js'

// ---------- is the bank there yet? ----------
let ready = null
export async function bankReady() {
  if (ready) return true
  try {
    const r = await query(
      `SELECT to_regclass('public.question_bank') IS NOT NULL
          AND to_regclass('public.question_harvest') IS NOT NULL
          AND to_regclass('public.question_reports') IS NOT NULL
          AND to_regclass('public.ai_usage_user_daily') IS NOT NULL
          AND EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_name = 'questions' AND column_name = 'bank_question_id') AS ok`
    )
    ready = r.rows[0].ok ? true : null
  } catch {
    ready = null
  }
  return Boolean(ready)
}

// ---------- text helpers ----------
// 'csc 415', 'CSC-415' -> 'CSC415'
export function courseKey(code) {
  const k = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return k || null
}
export const COURSE_KEY_SQL = (col) => `upper(regexp_replace(COALESCE(${col}, ''), '[^A-Za-z0-9]', '', 'g'))`

export function normText(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
}

export function promptKey(prompt) {
  return crypto.createHash('md5').update(normText(prompt).slice(0, 300)).digest('hex')
}

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'about', 'what', 'how', 'its', 'are', 'was', 'that', 'this', 'their', 'of'])
// Words to look for when a student names a topic.
export function topicTerms(topic) {
  return [...new Set(normText(topic).split(' ').filter((w) => w.length >= 3 && !STOP.has(w)))].slice(0, 6)
}

function grams(words, n) {
  const set = new Set()
  for (let i = 0; i + n <= words.length; i += 1) set.add(words.slice(i, i + n).join(' '))
  return set
}

// Are these words (nearly) really in the text? Allows small differences from
// scanning or spacing, never a made-up sentence.
export function supportedBy(quote, text) {
  const q = normText(quote)
  const qWords = q.split(' ').filter(Boolean)
  if (qWords.length < 4) return false
  const t = normText(text)
  if (t.includes(q)) return true
  if (qWords.length < 6) return false
  const textGrams = grams(t.split(' '), 4)
  const quoteGrams = [...grams(qWords, 4)]
  const hits = quoteGrams.filter((g) => textGrams.has(g)).length
  return hits / quoteGrams.length >= 0.6
}

// The page the quote is on (looking at the page the AI named first), or null.
export function locate(quote, pages, hintPage) {
  const hint = Number(hintPage)
  const order = [...pages].sort((a, b) => Math.abs(a.page - hint || 0) - Math.abs(b.page - hint || 0))
  for (const p of Number.isFinite(hint) ? order : pages) {
    if (supportedBy(quote, p.text)) return p.page
  }
  return null
}

// Checks the shape of one question from the AI. Returns it cleaned, or null.
export function cleanQuestion(q, { minOptions = 4, maxOptions = 4 } = {}) {
  const kind = ['mcq', 'short', 'theory'].includes(q?.kind) ? q.kind : null
  const prompt = String(q?.prompt || '').replace(/^\s*(?:q(?:uestion)?\s*)?\d+[a-z]?\s*[).:-]\s*/i, '').trim()
  const answer = q?.answer == null ? '' : String(q.answer).trim()
  if (!kind || prompt.length < 8 || prompt.length > 1500 || !answer) return null
  const explanation = String(q?.explanation || '').trim().slice(0, 600)
  const topic = String(q?.topic || '').trim().slice(0, 60) || null
  if (kind === 'mcq') {
    const options = Array.isArray(q.options)
      ? q.options.map((o) => String(o).replace(/^\s*\(?[A-E][).:]\s+/i, '').trim()).filter(Boolean)
      : []
    const letter = answer.toUpperCase().match(/^\(?([A-E])(?![A-Z])/)?.[1]
    if (options.length < minOptions || options.length > maxOptions || !letter) return null
    if (letter.charCodeAt(0) - 65 >= options.length) return null
    return { kind, prompt, options, answer: letter, explanation, topic }
  }
  return { kind, prompt, options: null, answer: answer.slice(0, 3000), explanation, topic }
}

// ---------- saving and finding ----------
// rows: [{ course_code, topic, kind, prompt, options, answer, explanation, origin,
//          source_resource_id, source_page, evidence, difficulty }]
// Returns the saved rows with their bank ids (existing ones are reused).
export async function saveToBank(rows) {
  const out = []
  for (const q of rows) {
    const r = await query(
      `INSERT INTO question_bank (course_key, course_code, topic, kind, prompt, options, answer, explanation,
                                  origin, source_resource_id, source_page, evidence, difficulty, prompt_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (source_resource_id, prompt_key) DO UPDATE SET prompt_key = EXCLUDED.prompt_key
       RETURNING id, status`,
      [
        courseKey(q.course_code), q.course_code || null, q.topic || null, q.kind, q.prompt,
        q.options ? JSON.stringify(q.options) : null, q.answer, q.explanation || null, q.origin,
        q.source_resource_id, q.source_page || null, q.evidence ? String(q.evidence).slice(0, 500) : null,
        q.difficulty || null, promptKey(q.prompt),
      ]
    )
    if (r.rows[0]?.status === 'active') out.push({ ...q, bank_id: r.rows[0].id })
  }
  return out
}

// Saved questions that fit, the ones this student hasn't had yet first,
// then real past questions, then the rest at random.
export async function findBankQuestions({ courseKey: key, resourceId, kinds, terms, pageFrom, pageTo, difficulty, userId, limit }) {
  if (!key && !resourceId) return []
  const patterns = terms?.length ? terms.map((t) => `%${t}%`) : null
  const r = await query(
    `SELECT b.id AS bank_id, b.kind, b.prompt, b.options, b.answer, b.explanation, b.origin,
            b.source_resource_id, b.source_page, b.topic
     FROM question_bank b
     JOIN resources r ON r.id = b.source_resource_id AND r.status = 'approved'
     WHERE b.status = 'active' AND b.kind = ANY($1::text[])
       AND ($2::text IS NULL OR b.course_key = $2)
       AND ($3::uuid IS NULL OR b.source_resource_id = $3)
       AND ($4::int IS NULL OR b.source_page >= $4)
       AND ($5::int IS NULL OR b.source_page <= $5)
       AND ($6::text IS NULL OR b.difficulty IS NULL OR b.difficulty = $6)
       AND ($7::text[] IS NULL OR b.topic ILIKE ANY($7) OR b.prompt ILIKE ANY($7))
       AND NOT EXISTS (SELECT 1 FROM question_reports x WHERE x.bank_question_id = b.id AND x.user_id = $8)
     ORDER BY EXISTS (SELECT 1 FROM questions q JOIN question_sets s ON s.id = q.set_id
                      WHERE q.bank_question_id = b.id AND s.user_id = $8),
              (b.origin = 'past') DESC, random()
     LIMIT $9`,
    [kinds, resourceId ? null : key, resourceId || null, pageFrom || null, pageTo || null, difficulty || null, patterns, userId, limit]
  )
  return r.rows
}

// Real past questions of the course, as style examples for new ones.
export async function pastStyleExamples(key, n = 8) {
  if (!key) return []
  const r = await query(
    `SELECT prompt FROM question_bank WHERE course_key = $1 AND origin = 'past' AND status = 'active'
     ORDER BY random() LIMIT $2`,
    [key, n]
  )
  return r.rows.map((x) => x.prompt)
}

// ---------- pulling real questions out of past-question files ----------
const HARVEST_CHARS = 20000
const HARVEST_MAX_CHUNKS = 4
const HARVEST_MAX_ATTEMPTS = 3

const HARVEST_SYSTEM = 'You pull exam questions out of a university past question paper for a question bank. You copy questions exactly; you never invent them.'

function harvestPrompt(courseCode, material) {
  return `Below is the text of a past question paper${courseCode ? ` for ${courseCode}` : ''}. Pages are marked [page N].
List every question in it. For each one give:
- "prompt": the question copied exactly as written, without its number. For multiple choice, only the question part.
- "kind": "mcq" if it has lettered options, "short" for a short answer, "theory" for an essay or long answer.
- "options": for "mcq", the option texts in order, without their letters (2 to 5 options). Otherwise null.
- "answer": for "mcq", the letter of the correct option. Otherwise a concise model answer (1 to 4 sentences). Use standard university knowledge of the subject. If you are not sure of the answer, use null.
- "explanation": one short sentence on why the answer is right.
- "page": the page number the question is on.
- "topic": the topic in 1 to 4 words.
Skip instructions to candidates, headings, marks and anything that is not a question.
Return only JSON: {"questions": [ ... ]}

${fenceMaterial(material)}`
}

function chunkPages(pages, maxChars) {
  const chunks = []
  let cur = []
  let size = 0
  for (const p of pages) {
    if (!p.text) continue
    const t = p.text.slice(0, maxChars)
    if (size + t.length > maxChars && cur.length) {
      chunks.push(cur)
      cur = []
      size = 0
    }
    cur.push({ page: p.page, text: t })
    size += t.length
  }
  if (cur.length) chunks.push(cur)
  return chunks
}

// One past-question file per call, if it fits in `budget` AI requests.
// Returns how many AI requests it used.
export async function harvestRound(budget) {
  if (budget <= 0 || !(await bankReady()) || (await aiPausedUntil())) return 0
  const pick = await query(
    `SELECT r.id, r.title, r.course_code, t.source_sha256, COALESCE(h.attempts, 0) AS attempts
     FROM resources r
     JOIN resource_types rt ON rt.id = r.resource_type_id AND rt.slug = 'past_question'
     JOIN resource_text t ON t.resource_id = r.id AND t.status = 'ready'
     LEFT JOIN question_harvest h ON h.resource_id = r.id
     WHERE r.status = 'approved'
       AND (h.resource_id IS NULL
            OR h.source_sha256 IS DISTINCT FROM t.source_sha256
            OR (h.status = 'waiting' AND (h.next_try_at IS NULL OR h.next_try_at <= now())))
     ORDER BY r.created_at DESC
     LIMIT 1`
  )
  const file = pick.rows[0]
  if (!file) return 0

  const pages = await getResourcePages(file.id)
  const chunks = chunkPages(pages, HARVEST_CHARS).slice(0, HARVEST_MAX_CHUNKS)
  const mark = (status, { found = 0, attempts = 0, error = null, waitMins = null } = {}) =>
    query(
      `INSERT INTO question_harvest (resource_id, source_sha256, status, found, attempts, error, next_try_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(mins => $7::int) END, now())
       ON CONFLICT (resource_id) DO UPDATE SET source_sha256 = EXCLUDED.source_sha256, status = EXCLUDED.status,
         found = EXCLUDED.found, attempts = EXCLUDED.attempts, error = EXCLUDED.error,
         next_try_at = EXCLUDED.next_try_at, updated_at = now()`,
      [file.id, file.source_sha256, status, found, attempts, error, waitMins]
    )

  if (!chunks.length) {
    await mark('done')
    return 0
  }
  if (chunks.length > budget) return 0 // not enough left today; tomorrow

  let used = 0
  try {
    const kept = []
    for (const chunk of chunks) {
      used += 1
      await countAiUse('harvest')
      const material = chunk.map((p) => `[page ${p.page}]\n${p.text}`).join('\n\n')
      const data = await geminiJson({ system: HARVEST_SYSTEM, prompt: harvestPrompt(file.course_code, material), temperature: 0 })
      for (const raw of Array.isArray(data?.questions) ? data.questions : []) {
        const q = cleanQuestion(raw, { minOptions: 2, maxOptions: 5 })
        if (!q) continue
        // It must really be in the paper.
        const page = locate(q.prompt, chunk, raw.page)
        if (!page) continue
        kept.push({
          ...q, course_code: file.course_code, origin: 'past', source_resource_id: file.id,
          source_page: page, evidence: q.prompt.slice(0, 300), difficulty: null,
        })
      }
      if (chunks.length > 1) await new Promise((r) => setTimeout(r, 4000)) // gentle on the free tier
    }
    const saved = await saveToBank(kept)
    await mark('done', { found: saved.length })
    console.log(`Past questions: ${saved.length} saved from "${file.title}"`)
  } catch (err) {
    const attempts = Number(file.attempts) + (err instanceof AiError && err.quota ? 0 : 1)
    if (attempts >= HARVEST_MAX_ATTEMPTS || (err instanceof AiError && !err.retry)) {
      await mark('failed', { attempts, error: String(err.message).slice(0, 300) })
    } else {
      await mark('waiting', { attempts, error: String(err.message).slice(0, 300), waitMins: err.quota ? 30 : 60 * attempts })
    }
    console.warn(`Past questions from "${file.title}" failed:`, err.message)
  }
  return used
}
