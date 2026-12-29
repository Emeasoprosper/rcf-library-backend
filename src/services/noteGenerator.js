// RCFMOUAULIBRARYreact/rcf-library-backend/src/services/noteGenerator.js
// Writes comprehensive lecture notes for a course, in stages, so even a free
// model produces long, careful notes instead of one rushed answer:
//   1. research  - looks the course up on the web (Google Search grounding on
//                  Gemini, web search on Claude) and plans it: description,
//                  objectives, a 12-14 week scheme of work, references
//   2. chapters  - one call per week, each a full teaching chapter
//   3. revision  - summary, glossary and revision questions with answers
//
// Provider: Claude when ANTHROPIC_API_KEY is set (best quality, paid);
// otherwise Gemini's free tier, trying the strongest model that answers.
import Anthropic from '@anthropic-ai/sdk'

// NOTES_GEMINI_API_KEY lets notes use their own key (e.g. one with billing
// on) so they don't share the free quota with Bro Paul's chatting.
const GEMINI_API_KEY = process.env.NOTES_GEMINI_API_KEY || process.env.GEMINI_API_KEY
// Strongest first. Models that don't exist (or aren't free) for this key are
// skipped automatically, and the one that worked is remembered.
const GEMINI_CANDIDATES = [
  process.env.NOTES_GEMINI_MODEL,
  'gemini-3.5-pro',
  'gemini-3.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
].filter((m, i, all) => m && all.indexOf(m) === i)
const CLAUDE_MODEL = process.env.NOTES_CLAUDE_MODEL || 'claude-opus-5-5'

// Free backup when Gemini's free limit runs out: Groq (open models, its own
// free daily allowance). Strongest first; override with NOTES_GROQ_MODELS.
const GROQ_API_KEY = process.env.GROQ_API_KEY
const GROQ_MODELS = (process.env.NOTES_GROQ_MODELS || 'openai/gpt-oss-120b,llama-3.3-70b-versatile,openai/gpt-oss-20b')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean)

// Order: Claude (paid) if set; otherwise Groq first when it has a key (far
// faster than Gemini's small free allowance, which only manages about one
// course a day), with Gemini as the backup. NOTES_PROVIDER=gemini puts
// Gemini first again.
const GEMINI_FIRST = process.env.NOTES_PROVIDER === 'gemini'

export function notesProvider() {
  if (process.env.ANTHROPIC_API_KEY) return { name: 'claude', model: CLAUDE_MODEL, backups: [] }
  if (GROQ_API_KEY && !(GEMINI_FIRST && GEMINI_API_KEY)) {
    return { name: 'groq', model: GROQ_MODELS[0], backups: GEMINI_API_KEY ? ['gemini'] : [] }
  }
  if (GEMINI_API_KEY) return { name: 'gemini', model: workingGemini.default || GEMINI_CANDIDATES[0], backups: GROQ_API_KEY ? ['groq'] : [] }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- Gemini ----------
const workingGemini = {} // 'search' | 'default' -> model name that answered

async function geminiOnce(model, { system, prompt, search, maxTokens }) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4 },
        ...(search ? { tools: [{ google_search: {} }] } : {}),
      }),
      signal: AbortSignal.timeout(240000),
    }
  )
  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`Gemini ${model} ${res.status}: ${body.slice(0, 200)}`)
    err.status = res.status
    err.body = body // full text: says which quota (per minute / per day / none)
    throw err
  }
  const data = await res.json()
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim()
  if (!text) throw Object.assign(new Error(`Gemini ${model} returned no text (${data.candidates?.[0]?.finishReason || 'unknown'})`), { status: 502 })
  return text
}

// Models this key can't use for a while: model -> until (ms).
//  - no free quota at all for it ("limit: 0") or not found: skip for a day
//  - today's quota used up ("PerDay"): skip for a few hours
const unusable = new Map()
const HOUR = 60 * 60 * 1000

// What a Gemini 429 means: 'none' (no free quota for this model), 'daily'
// (today's quota used up) or 'minute' (too fast; wait a little).
function quotaKind(err) {
  const msg = String(err.body || err.message || '')
  if (/limit:\s*0\b|free_tier[^"]*"\s*,?\s*"?quotaValue"?:\s*"?0/i.test(msg)) return 'none'
  if (/PerDay|per day|daily/i.test(msg)) return 'daily'
  return 'minute'
}

export class QuotaError extends Error {
  constructor(message) {
    super(message)
    this.code = 'QUOTA'
  }
}

async function askGemini(opts) {
  const slot = opts.search ? 'search' : 'default'
  const order = (workingGemini[slot] ? [workingGemini[slot], ...GEMINI_CANDIDATES.filter((m) => m !== workingGemini[slot])] : GEMINI_CANDIDATES)
    .filter((m) => (unusable.get(m) || 0) < Date.now())
  let lastErr
  let quotaOnly = true
  let sawQuota = false // any model out of its limit: the job waits instead of failing
  for (const model of order) {
    let search = opts.search
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const text = await geminiOnce(model, { ...opts, search })
        workingGemini[slot] = model
        return { text, model }
      } catch (err) {
        lastErr = err
        if (err.status === 429) {
          sawQuota = true
          const kind = quotaKind(err)
          if (kind === 'none') { unusable.set(model, Date.now() + 24 * HOUR); break }
          if (kind === 'daily') { unusable.set(model, Date.now() + 3 * HOUR); break }
          if (attempt < 2) { await sleep([20000, 45000][attempt]); continue } // per-minute limit
          break
        }
        quotaOnly = false
        if (err.status >= 500) { await sleep(10000); continue }
        // Google Search not allowed for this model/key: same request without it.
        if (search && err.status === 400) { search = false; continue }
        if (err.status === 404) unusable.set(model, Date.now() + 24 * HOUR)
        break
      }
    }
  }
  if ((quotaOnly || sawQuota) && lastErr) throw new QuotaError('The free Gemini limit is used up for now')
  throw lastErr || new QuotaError('No Gemini model is available right now')
}

// ---------- Claude ----------
let claudeClient = null
async function askClaude({ system, prompt, search, maxTokens }) {
  claudeClient ||= new Anthropic()
  const tools = search ? [{ type: 'web_search_20260209', name: 'web_search', max_uses: 8 }] : undefined
  let messages = [{ role: 'user', content: prompt }]
  // Web search can pause a long turn; resume it (bounded).
  for (let i = 0; i < 5; i += 1) {
    const msg = await claudeClient.beta.messages
      .stream({
        model: CLAUDE_MODEL,
        max_tokens: Math.max(maxTokens, 16000),
        system,
        messages,
        ...(tools ? { tools } : {}),
        output_config: { effort: 'high' },
        // If a safety check declines, the API re-runs on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      })
      .finalMessage()
    if (msg.stop_reason === 'pause_turn') {
      messages = [{ role: 'user', content: prompt }, { role: 'assistant', content: msg.content }]
      continue
    }
    if (msg.stop_reason === 'refusal') throw new Error('Claude declined to write this section')
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim()
    if (!text) throw new Error('Claude returned no text')
    return { text, model: msg.model }
  }
  throw new Error('Claude kept pausing; gave up')
}

// ---------- Groq (free backup) ----------
// OpenAI-compatible chat API. No web search, so the research step relies on
// what the model already knows about the course.
async function groqOnce(model, { system, prompt, maxTokens }) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      // The free plan allows ~8K tokens a minute: keep each answer inside that.
      max_completion_tokens: Math.min(maxTokens, 6500),
      temperature: 0.4,
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
    }),
    signal: AbortSignal.timeout(240000),
  })
  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`Groq ${model} ${res.status}: ${body.slice(0, 200)}`)
    err.status = res.status
    err.body = body
    err.retryAfter = Number(res.headers.get('retry-after')) || 0
    throw err
  }
  const data = await res.json()
  const text = String(data.choices?.[0]?.message?.content || '').trim()
  if (!text) throw Object.assign(new Error(`Groq ${model} returned no text`), { status: 502 })
  return text
}

async function askGroq(opts) {
  const order = GROQ_MODELS.filter((m) => (unusable.get(`groq:${m}`) || 0) < Date.now())
  let lastErr
  let quotaOnly = true
  let sawQuota = false // any model out of its limit: the job waits instead of failing
  for (const model of order) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return { text: await groqOnce(model, opts), model: `groq/${model}` }
      } catch (err) {
        lastErr = err
        if (err.status === 429) {
          sawQuota = true
          // Per-day allowance used up: this model is done for a while.
          if (/per day|TPD|RPD|daily/i.test(err.body || '')) { unusable.set(`groq:${model}`, Date.now() + 3 * HOUR); break }
          // Per-minute: wait as long as Groq says (capped), then retry.
          if (attempt < 3) { await sleep(Math.min(Math.max(err.retryAfter, 20), 90) * 1000); continue }
          break
        }
        quotaOnly = false
        if (err.status >= 500) { await sleep(10000); continue }
        // 413 (too large for the free minute) / 400 / 404: try the next model.
        if (err.status === 404) unusable.set(`groq:${model}`, Date.now() + 24 * HOUR)
        break
      }
    }
  }
  if ((quotaOnly || sawQuota) && lastErr) throw new QuotaError('The free Groq limit is used up for now')
  throw lastErr || new QuotaError('No Groq model is available right now')
}

// Claude (if a key is set) > free Gemini > free Groq backup. When every free
// service is out for now, a QuotaError makes the job pause and resume later.
// Which models wrote the current pack (shown on the admin page).
let writers = new Set()

async function ask(opts) {
  const result = await askAny(opts)
  writers.add(result.model)
  return result
}

async function askAny(opts) {
  const provider = notesProvider()
  if (!provider) throw new Error('No AI key configured (set GEMINI_API_KEY or GROQ_API_KEY, or ANTHROPIC_API_KEY for Claude)')
  if (provider.name === 'claude') return askClaude(opts)
  if (provider.name === 'groq') {
    try {
      return await askGroq(opts)
    } catch (err) {
      if (err.code !== 'QUOTA' || !GEMINI_API_KEY) throw err
      console.warn('Groq free limit reached; writing with the Gemini backup.')
      return askGemini(opts)
    }
  }
  try {
    return await askGemini(opts)
  } catch (err) {
    if (err.code !== 'QUOTA' || !GROQ_API_KEY) throw err
    console.warn('Gemini free limit reached; writing with the Groq backup.')
    return askGroq(opts)
  }
}

// ---------- Prompts ----------
export const TEACHER = `You are an experienced lecturer at a Nigerian university and an outstanding teacher. You write lecture notes for undergraduates at Michael Okpara University of Agriculture, Umudike (MOUAU), following the NUC CCMAS curriculum.

Your notes must be:
- Accurate and complete: cover the topic as a good lecturer would over a full week of classes.
- Easy to understand: plain English, short paragraphs, every technical term defined the first time it appears, ideas built step by step from simple to advanced.
- Practical: worked examples solved step by step, real-life and Nigerian/African examples where they fit naturally.

Formatting rules (the notes are printed as a PDF, so follow them exactly):
- Use Markdown only: ### for section headings, #### for sub-headings, - for bullet points, 1. for numbered steps, **bold** for key terms, and pipe tables (| a | b |) for comparisons.
- Write maths in plain text, e.g. x^2 + 3x - 4 = 0, sqrt(b^2 - 4ac), (a + b)/2, sum of x from i = 1 to n. Never use LaTeX, $ signs or HTML.
- No emojis. Do not include links or citation markers like [1].
- Start directly with the content. No greetings, no "Sure, here are…", no closing remarks.`

export function cleanText(s) {
  return String(s || '')
    .replace(/\[\d+(?:,\s*\d+)*\]/g, '') // citation markers
    .replace(/\$\$?([^$]+)\$\$?/g, '$1') // stray LaTeX delimiters
    .replace(/\\\(|\\\)|\\\[|\\\]/g, '')
    .replace(/<[^>]+>/g, '')
    .trim()
}

// Models sometimes slip on JSON (a trailing or missing comma, smart quotes,
// a comment). Try as written, then with the usual slips repaired.
function parseJsonBlock(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const raw = fenced ? fenced[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    return JSON.parse(raw)
  } catch {
    const repaired = raw
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/^\s*\/\/.*$/gm, '') // whole-line comments
      .replace(/,\s*([}\]])/g, '$1') // trailing commas
      .replace(/("|\d|true|false|null|[}\]])\s*\n(\s*)(?=["{[])/g, '$1,\n$2') // missing comma between lines
    return JSON.parse(repaired)
  }
}

export function planPrompt({ courseCode, title, level, department }) {
  const what = [courseCode, title].filter(Boolean).join(' – ')
  return `Research the university course "${what}"${level ? ` (${level} level)` : ''}${department ? ` in the Department of ${department}` : ''} as taught in Nigerian universities (MOUAU first, then the NUC CCMAS course content, then other Nigerian universities' course outlines).

Then plan comprehensive lecture notes for it. Reply with ONE JSON object in a \`\`\`json block, nothing else:
{
  "courseCode": "e.g. MTH 211 (keep the code given; empty string if none)",
  "courseTitle": "the official course title",
  "level": "e.g. 200",
  "units": "credit units if known, else empty string",
  "description": "4-6 sentence course description in plain English",
  "objectives": ["6-8 learning outcomes starting with a verb"],
  "schemeOfWork": [
    { "week": 1, "topic": "Topic title", "subtopics": ["3-6 subtopics"] }
  ],
  "references": ["5-8 standard textbooks: Author (Year). Title. Publisher."]
}
The scheme of work must have 12 to 14 weeks covering the whole syllabus in teaching order, with no revision or exam weeks.`
}

async function planCourse(input) {
  const { text, model } = await ask({ system: TEACHER, prompt: planPrompt(input), search: true, maxTokens: 6000 })
  return { ...parsePlan(text, input), model }
}

// Turns the AI's plan reply into a clean plan (throws if unusable).
export function parsePlan(text, { courseCode, title, level } = {}) {
  const plan = parseJsonBlock(text)
  const weeks = (Array.isArray(plan.schemeOfWork) ? plan.schemeOfWork : [])
    .filter((w) => w && w.topic)
    .slice(0, 15)
    .map((w, i) => ({ week: i + 1, topic: cleanText(w.topic), subtopics: (w.subtopics || []).map(cleanText).filter(Boolean).slice(0, 8) }))
  if (weeks.length < 6) throw new Error('The course plan came back too short')
  return {
    courseCode: (plan.courseCode || courseCode || '').toString().toUpperCase().replace(/\s+/g, ' ').trim(),
    courseTitle: cleanText(plan.courseTitle || title || courseCode),
    level: cleanText(plan.level || level || ''),
    units: cleanText(plan.units || ''),
    description: cleanText(plan.description || ''),
    objectives: (plan.objectives || []).map(cleanText).filter(Boolean).slice(0, 10),
    schemeOfWork: weeks,
    references: (plan.references || []).map(cleanText).filter(Boolean).slice(0, 10),
  }
}

export function chapterPrompt(plan, week) {
  const outline = plan.schemeOfWork.map((w) => `Week ${w.week}: ${w.topic}`).join('\n')
  return `Course: ${plan.courseCode} ${plan.courseTitle}${plan.level ? ` (${plan.level} level)` : ''}
Full scheme of work (for context, so you don't repeat other weeks):
${outline}

Write the complete lecture notes for WEEK ${week.week}: ${week.topic}
Subtopics to cover: ${week.subtopics.join('; ') || 'as appropriate'}

Structure:
### Learning outcomes
(4-6 bullet points: "By the end of this week you should be able to…")
### Introduction
(why this topic matters, linking to what came before)
Then one ### section per subtopic, each with clear explanations, definitions in **bold**, diagrams described in words or tables, and at least one worked example solved step by step where the subject allows.
### Key points to remember
(8-12 short bullet points)
### Practice questions
(5-8 questions, mixing short-answer and problem-solving)
### Answers to practice questions
(short, clear model answers or solution steps)

Aim for about 2,000-3,000 words. Do not include the week title as a heading; it is added for you.`
}

async function writeChapter(plan, week) {
  const { text } = await ask({ system: TEACHER, prompt: chapterPrompt(plan, week), search: false, maxTokens: 12000 })
  return cleanText(text)
}

export function revisionPrompt(plan) {
  const outline = plan.schemeOfWork.map((w) => `Week ${w.week}: ${w.topic} (${w.subtopics.join(', ')})`).join('\n')
  return `Course: ${plan.courseCode} ${plan.courseTitle}
Topics covered:
${outline}

Write the final revision chapter for these lecture notes:
### Course summary
(one short paragraph per week)
### Glossary
(25-40 key terms from the whole course, each as "- **Term**: plain-English definition", alphabetical)
### Exam-style revision questions
(15-20 questions in the style of a Nigerian university exam, grouped as Section A short answer and Section B essay/problem questions)
### Model answers and marking hints
(concise answers or solution outlines for every question)
### Study tips for this course
(5-8 practical tips)`
}

async function writeRevision(plan) {
  const { text } = await ask({ system: TEACHER, prompt: revisionPrompt(plan), search: false, maxTokens: 12000 })
  return cleanText(text)
}

// onProgress(percent, stepText) is called as each stage finishes.
// draft / saveDraft: the plan and finished chapters are saved as they're
// written, so a job stopped by the free AI limit (or a restart) carries on
// where it left off instead of starting again.
export async function generateCourseNotes({ courseCode, title, level, department }, onProgress = () => {}, { draft = null, saveDraft = async () => {} } = {}) {
  const provider = notesProvider()
  writers = new Set()
  let plan = draft?.plan
  if (!plan) {
    onProgress(3, `Researching the course (${provider?.name || 'no AI'})`)
    plan = await planCourse({ courseCode, title, level, department })
    await saveDraft({ plan, chapters: [] })
  }
  const chapters = Array.isArray(draft?.chapters) ? [...draft.chapters] : []
  const total = plan.schemeOfWork.length + 1
  onProgress(10 + Math.round((chapters.length / total) * 80), chapters.length ? `Resuming: ${chapters.length} of ${plan.schemeOfWork.length} weeks already written` : `Planned ${plan.schemeOfWork.length} weeks`)

  for (const week of plan.schemeOfWork) {
    if (chapters.some((c) => c.week === week.week)) continue
    onProgress(10 + Math.round((chapters.length / total) * 80), `Writing week ${week.week} of ${plan.schemeOfWork.length}: ${week.topic}`)
    chapters.push({ ...week, markdown: await writeChapter(plan, week) })
    await saveDraft({ plan, chapters })
    if (provider?.name !== 'claude') await sleep(4000) // stay inside free-tier per-minute limits
  }
  let revision = draft?.revision
  if (!revision) {
    onProgress(88, 'Writing the revision chapter')
    revision = await writeRevision(plan)
    await saveDraft({ plan, chapters, revision })
  }
  onProgress(92, 'Laying out the PDF')
  chapters.sort((a, b) => a.week - b.week)
  const used = [...writers].join(' + ')
  return { ...plan, chapters, revision, provider: provider?.name, model: used || workingGemini.default || plan.model }
}

// How far a saved draft got, for "3 of 13 weeks written".
export function draftProgress(draft) {
  const weeks = draft?.plan?.schemeOfWork?.length || 0
  return { weeks, written: Array.isArray(draft?.chapters) ? draft.chapters.length : 0 }
}
