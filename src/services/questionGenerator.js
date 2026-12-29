// rcf-library-backend/src/services/questionGenerator.js
// Builds a practice set for a student:
//  1. takes saved questions from the shared bank first (questionBank.js),
//  2. only if there are not enough, asks Gemini to write the rest from the
//     library's own text (never chats, names or phone numbers),
//  3. keeps an AI question only if the words it rests on are really on the
//     page it names, then saves it to the bank for everyone.
// Works before the bank SQL is run too (then it only writes with the AI).
import { pool, query } from '../db/pool.js'
import { extractResourceText, getResourcePages, readingTablesReady } from './textExtraction.js'
import { queuePosition } from './textQueue.js'
import {
  AiError, aiPausedUntil, countAiUse, countUserAi, fenceMaterial, geminiJson, httpError, userAiUsedToday, userDailyLimit,
} from './studyAi.js'
import {
  bankReady, cleanQuestion, COURSE_KEY_SQL, courseKey, findBankQuestions, locate, pastStyleExamples, saveToBank, topicTerms,
} from './questionBank.js'

const MAX_SOURCE_CHARS = 24000
const MAX_STYLE_CHARS = 4000
const MAX_COURSE_FILES = 6

export const MODE_DEFAULTS = {
  practice: { label: 'Practice', count: 10, minutesPerQuestion: null, mix: '70% multiple choice, 30% short answer' },
  cat: { label: 'CAT', count: 15, minutesPerQuestion: 1.5, mix: '80% multiple choice, 20% short answer' },
  exam: { label: 'Exam', count: 25, minutesPerQuestion: 2, mix: '50% multiple choice, 30% short answer, 20% theory (essay)' },
}

// What the student picked: objective, theory or mixed.
export const QUESTION_TYPES = {
  objective: { label: 'Objective', kinds: ['mcq'], mix: '100% multiple choice' },
  theory: { label: 'Theory', kinds: ['short', 'theory'], mix: '50% short answer, 50% theory (essay)' },
  mixed: { label: 'Mixed', kinds: ['mcq', 'short', 'theory'], mix: null }, // the mode's own mix
}
const KIND_ORDER = { mcq: 0, short: 1, theory: 2 }

// ---------- the file must be read first ----------
async function fetchResourceTextRow(resourceId) {
  const result = await query(
    `SELECT r.title, r.course_code, r.file_id, r.file_type, r.file_sha256, t.status
     FROM resources r
     LEFT JOIN resource_text t ON t.resource_id = r.id
     WHERE r.id = $1 AND r.status = 'approved'`,
    [resourceId]
  )
  return result.rows[0] || null
}

async function loadResourceText(resourceId) {
  if (!(await readingTablesReady())) throw httpError(409, 'Study reading is being upgraded. Please try again later.')
  let row = await fetchResourceTextRow(resourceId)
  if (!row) throw httpError(404, 'Resource not found')

  // Not read yet (the background reader hasn't reached it): read it now,
  // once, by code. A scanned file goes to the AI reading queue instead.
  if (!row.status) {
    await extractResourceText({ id: resourceId, file_id: row.file_id, file_type: row.file_type, file_sha256: row.file_sha256 })
    row = await fetchResourceTextRow(resourceId)
  }

  if (['queued', 'reading', 'needs_ocr'].includes(row.status)) {
    const pos = row.status === 'reading' ? null : await queuePosition(resourceId).catch(() => null)
    throw httpError(
      409,
      row.status === 'reading'
        ? 'Our AI is reading this scanned file right now. Questions will be ready soon.'
        : `This file is scanned or handwritten, so our AI is reading it first${pos ? ` (number ${pos} in the queue)` : ''}. Check back later.`
    )
  }
  if (row.status !== 'ready') {
    throw httpError(
      400,
      row.status === 'failed' || row.status === 'needs_review'
        ? 'We could not read this file, so questions cannot be made from it yet. An admin has been shown it.'
        : 'Questions cannot be generated from this kind of file yet.'
    )
  }
  return row
}

// ---------- choosing the text the AI sees ----------
// Pages of one file, all of a range, or spread evenly over a whole book.
function pickPages(pages, pageFrom, pageTo, maxChars = MAX_SOURCE_CHARS) {
  let pool = pages.filter((p) => p.text)
  const ranged = Boolean(pageFrom || pageTo)
  if (ranged) pool = pool.filter((p) => (!pageFrom || p.page >= pageFrom) && (!pageTo || p.page <= pageTo))
  if (pool.length === 0) return []

  const totalChars = pool.reduce((sum, p) => sum + p.text.length, 0)
  if (totalChars <= maxChars) return pool
  if (ranged) {
    const chosen = []
    let used = 0
    for (const p of pool) {
      if (used + p.text.length > maxChars) break
      chosen.push(p)
      used += p.text.length
    }
    return chosen.length ? chosen : [{ page: pool[0].page, text: pool[0].text.slice(0, maxChars) }]
  }
  // Whole book: sample pages spread evenly so questions cover it all.
  const avg = totalChars / pool.length
  const n = Math.max(1, Math.floor(maxChars / avg))
  const step = pool.length / n
  return Array.from({ length: n }, (_, i) => pool[Math.floor(i * step)])
}

// Notes and books of a course (not its past papers), the pages that mention
// the topic first. Returns [{ resourceId, pages }].
async function courseSources(key, terms) {
  const files = await query(
    `SELECT r.id
     FROM resources r
     JOIN resource_types rt ON rt.id = r.resource_type_id
     JOIN resource_text t ON t.resource_id = r.id AND t.status = 'ready'
     WHERE r.status = 'approved' AND rt.slug <> 'past_question' AND ${COURSE_KEY_SQL('r.course_code')} = $1
     ORDER BY r.created_at DESC
     LIMIT ${MAX_COURSE_FILES}`,
    [key]
  )
  const ids = files.rows.map((r) => r.id)
  if (!ids.length) return []

  const byFile = new Map()
  if (terms.length) {
    const hits = await query(
      `SELECT resource_id, page, text FROM resource_pages
       WHERE resource_id = ANY($1::uuid[]) AND text ILIKE ANY($2::text[])
       LIMIT 300`,
      [ids, terms.map((t) => `%${t}%`)]
    )
    const scored = hits.rows
      .map((p) => {
        const low = p.text.toLowerCase()
        return { ...p, score: terms.reduce((n, t) => n + low.split(t).length - 1, 0) }
      })
      .sort((a, b) => b.score - a.score)
    let used = 0
    for (const p of scored) {
      if (used + p.text.length > MAX_SOURCE_CHARS) continue
      used += p.text.length
      if (!byFile.has(p.resource_id)) byFile.set(p.resource_id, [])
      byFile.get(p.resource_id).push({ page: p.page, text: p.text })
    }
  } else {
    const share = Math.floor(MAX_SOURCE_CHARS / ids.length)
    for (const id of ids) {
      const pages = pickPages(await getResourcePages(id), null, null, share)
      if (pages.length) byFile.set(id, pages)
    }
  }
  return [...byFile.entries()].map(([resourceId, pages]) => ({ resourceId, pages: pages.sort((a, b) => a.page - b.page) }))
}

// Style examples: real past questions of the course from the bank, or the
// raw text of a past-question file when the bank has none yet.
async function styleExamples(key, excludeId, useBank) {
  if (!key) return null
  if (useBank) {
    const prompts = await pastStyleExamples(key, 8)
    if (prompts.length) return prompts.map((p) => `- ${p}`).join('\n').slice(0, MAX_STYLE_CHARS)
  }
  const r = await query(
    `SELECT r.id
     FROM resources r
     JOIN resource_types rt ON rt.id = r.resource_type_id
     JOIN resource_text t ON t.resource_id = r.id AND t.status = 'ready'
     WHERE rt.slug = 'past_question' AND r.status = 'approved'
       AND ${COURSE_KEY_SQL('r.course_code')} = $1 AND ($2::uuid IS NULL OR r.id <> $2::uuid)
     ORDER BY r.created_at DESC
     LIMIT 1`,
    [key, excludeId || null]
  )
  const id = r.rows[0]?.id
  if (!id) return null
  const text = (await getResourcePages(id)).map((p) => p.text).join('\n').trim()
  return text ? text.slice(0, MAX_STYLE_CHARS) : null
}

// ---------- writing with the AI ----------
const WRITER_SYSTEM =
  'You are an examiner at a Nigerian university (MOUAU). You write exam questions only from the study material you are given, and you show where in it each answer is.'

function writerPrompt({ count, difficulty, mix, topic, material, style, avoid }) {
  return `Write ${count} ${difficulty} questions${topic ? ` about "${topic}"` : ''} using ONLY the study material below.
Question mix: ${mix}.

Rules:
- Every question, answer and explanation must come from the material. Never use outside facts. If the material does not cover something, do not ask about it. Fewer good questions are better than made-up ones.
- Multiple choice: exactly 4 options, one correct. "answer" is only the letter A, B, C or D. Do not put letters inside the option text.
- Short answer: "answer" is a concise model answer (1-3 sentences). Theory: "answer" is a model answer outline (3-6 sentences).
- "explanation": one short sentence on why the answer is correct.
- "source" and "page": the file label and page from the marker above the text you used, for example [S1 page 7] gives "S1" and 7.
- "quote": copy one or two sentences from that page EXACTLY, word for word, that support the answer.
- "topic": the topic in 1 to 4 words.
- No two questions may test the same fact.
${avoid.length ? `\nThese questions already exist. Do not repeat them:\n${avoid.map((a) => `- ${a.slice(0, 160)}`).join('\n')}\n` : ''}
Return ONLY JSON:
{"questions": [{"kind": "mcq" | "short" | "theory", "prompt": string, "options": [4 strings] or null, "answer": string, "explanation": string, "source": string, "page": number, "quote": string, "topic": string}]}
${style ? `\nREAL PAST QUESTIONS FOR THIS COURSE. Copy only their style, wording and difficulty. Do NOT reuse them:\n${fenceMaterial(style)}\n` : ''}
STUDY MATERIAL:
${material}`
}

// sources: [{ resourceId, pages }]. Returns checked questions with their
// source file and page; anything the text does not support is dropped.
async function writeQuestions({ sources, count, difficulty, mix, topic, style, avoid }) {
  const labelled = sources.map((s, i) => ({ ...s, label: `S${i + 1}` }))
  const material = fenceMaterial(
    labelled.map((s) => s.pages.map((p) => `[${s.label} page ${p.page}]\n${p.text}`).join('\n\n')).join('\n\n').slice(0, MAX_SOURCE_CHARS + 2000)
  )
  const data = await geminiJson({ system: WRITER_SYSTEM, prompt: writerPrompt({ count, difficulty, mix, topic, material, style, avoid }), temperature: 0.4 })
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(data?.questions) ? data.questions : []) {
    const q = cleanQuestion(raw)
    if (!q) continue
    const key = q.prompt.toLowerCase()
    if (seen.has(key)) continue
    // Find the quote on the page it names, or anywhere in the material.
    const named = labelled.find((s) => s.label === String(raw.source || '').trim().toUpperCase())
    let found = null
    for (const s of named ? [named, ...labelled.filter((x) => x !== named)] : labelled) {
      const page = locate(raw.quote, s.pages, raw.page)
      if (page) {
        found = { resourceId: s.resourceId, page }
        break
      }
    }
    if (!found) continue // the text doesn't support it: not created
    seen.add(key)
    out.push({ ...q, source_resource_id: found.resourceId, source_page: found.page, evidence: String(raw.quote).slice(0, 500), origin: 'ai', difficulty })
    if (out.length >= count) break
  }
  return out
}

// Why the AI can't be used for this student right now, or null.
async function aiBlocked(userId, useBank) {
  if (!process.env.GEMINI_API_KEY) return 'AI is not configured on the server.'
  if (await aiPausedUntil()) return 'The AI is resting because the free daily limit was reached. It comes back by itself later.'
  if (useBank) {
    const limit = await userDailyLimit()
    if ((await userAiUsedToday(userId)) >= limit) {
      return limit === 0 ? 'AI-written questions are switched off for now.' : `You have used your ${limit} AI question requests for today. Saved questions still work.`
    }
  }
  return null
}

// ---------- the whole thing ----------
// Either resourceId (questions from one file) or courseCode (from all the
// course's library material, optionally on one topic).
export async function buildQuestionSet({ userId, resourceId = null, courseCode = null, topic = '', count, type = 'mixed', mode = 'practice', difficulty = 'medium', pageFrom = null, pageTo = null }) {
  const cfg = MODE_DEFAULTS[mode]
  const qtype = QUESTION_TYPES[type]
  if (!cfg || !qtype) throw httpError(400, 'Invalid choice')
  const useBank = await bankReady()
  const terms = topicTerms(topic)
  const cleanTopic = String(topic || '').trim().slice(0, 80) || null

  let key
  let shownCode
  let title
  if (resourceId) {
    const row = await loadResourceText(resourceId)
    key = courseKey(row.course_code)
    shownCode = row.course_code || null
    title = `${cfg.label}: ${row.title}`
  } else {
    if (!(await readingTablesReady())) throw httpError(409, 'Study reading is being upgraded. Please try again later.')
    key = courseKey(courseCode)
    if (!key) throw httpError(400, 'Choose a course')
    const named = await query(
      `SELECT course_code FROM resources WHERE status = 'approved' AND ${COURSE_KEY_SQL('course_code')} = $1 LIMIT 1`,
      [key]
    )
    shownCode = named.rows[0]?.course_code || String(courseCode).trim().toUpperCase()
    title = `${cfg.label}: ${shownCode}${cleanTopic ? ` – ${cleanTopic}` : ''}`
  }

  // 1. The bank first.
  const fromBank = useBank
    ? await findBankQuestions({
        courseKey: key, resourceId, kinds: qtype.kinds, terms, pageFrom, pageTo,
        difficulty: resourceId ? difficulty : null, userId, limit: count,
      })
    : []

  // 2. The AI only for what is missing.
  let fromAi = []
  let note = null
  const need = count - fromBank.length
  if (need > 0) {
    note = await aiBlocked(userId, useBank)
    if (!note) {
      const sources = resourceId
        ? [{ resourceId, pages: pickPages(await getResourcePages(resourceId), pageFrom, pageTo) }].filter((s) => s.pages.length)
        : await courseSources(key, terms)
      if (!sources.length) {
        note = resourceId
          ? 'No readable text was found in that page range.'
          : cleanTopic
            ? `The library has no notes or books for ${shownCode} that mention "${cleanTopic}".`
            : `The library has no readable notes or books for ${shownCode} yet.`
      } else {
        try {
          if (useBank) await countUserAi(userId)
          await countAiUse('questions')
          const style = await styleExamples(key, resourceId, useBank)
          const written = await writeQuestions({
            sources,
            count: Math.min(need + 2, 30),
            difficulty,
            mix: qtype.mix || cfg.mix,
            topic: cleanTopic,
            style,
            avoid: fromBank.map((q) => q.prompt).slice(0, 30),
          })
          const wanted = written.filter((q) => qtype.kinds.includes(q.kind)).slice(0, need)
          fromAi = useBank
            ? await saveToBank(wanted.map((q) => ({ ...q, course_code: shownCode, topic: q.topic || cleanTopic })))
            : wanted
          if (!fromAi.length) note = 'The AI could not write questions that the material supports. Try other pages or another topic.'
        } catch (err) {
          if (!(err instanceof AiError)) throw err
          note = err.quota ? 'The AI is resting because the free limit was reached. It comes back by itself later.' : 'The AI is busy right now. Try again in a minute.'
        }
      }
    }
  }

  const all = [...fromBank, ...fromAi].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  if (all.length < Math.min(3, count)) {
    // Not 502/503: those make the site think the server is down.
    throw httpError(/resting|used your|switched off/.test(note || '') ? 429 : 422, note || 'Not enough questions could be made. Try again.')
  }

  // 3. Save the student's set.
  const timeLimit = cfg.minutesPerQuestion ? Math.ceil(all.length * cfg.minutesPerQuestion) : null
  const client = await pool.connect()
  let setId
  try {
    await client.query('BEGIN')
    const set = useBank
      ? await client.query(
          `INSERT INTO question_sets (user_id, resource_id, title, mode, difficulty, page_from, page_to, time_limit_min, course_code, topic, qtype)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [userId, resourceId, title.slice(0, 120), mode, difficulty, pageFrom, pageTo, timeLimit, shownCode, cleanTopic, type]
        )
      : await client.query(
          `INSERT INTO question_sets (user_id, resource_id, title, mode, difficulty, page_from, page_to, time_limit_min)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [userId, resourceId, title.slice(0, 120), mode, difficulty, pageFrom, pageTo, timeLimit]
        )
    setId = set.rows[0].id
    for (let i = 0; i < all.length; i += 1) {
      const q = all[i]
      const options = q.options ? JSON.stringify(q.options) : null
      if (useBank) {
        await client.query(
          `INSERT INTO questions (set_id, position, kind, prompt, options, answer, explanation, bank_question_id, origin, source_resource_id, source_page)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [setId, i + 1, q.kind, q.prompt, options, q.answer, q.explanation, q.bank_id || null, q.origin, q.source_resource_id, q.source_page]
        )
      } else {
        await client.query(
          `INSERT INTO questions (set_id, position, kind, prompt, options, answer, explanation)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [setId, i + 1, q.kind, q.prompt, options, q.answer, q.explanation]
        )
      }
    }
    if (useBank) {
      const ids = all.map((q) => q.bank_id).filter(Boolean)
      if (ids.length) await client.query(`UPDATE question_bank SET times_used = times_used + 1 WHERE id = ANY($1::uuid[])`, [ids])
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  return {
    id: setId,
    fromBank: fromBank.length,
    fromAi: fromAi.length,
    note: all.length < count ? `Only ${all.length} of ${count} questions are ready.${note ? ` ${note}` : ''}` : null,
  }
}
