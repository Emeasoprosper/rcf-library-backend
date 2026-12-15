// rcf-library-backend/src/utils/searchTerms.js
// People type a subject the way they say it ("maths 102"), but files and
// courses use the code ("MTH 102"). This maps one to the other for search.

// Each group: everyday words, then the course-code letters they can mean.
const SUBJECTS = [
  [['math', 'maths', 'mathematics', 'mathematic', 'mths', 'mat'], ['mth']],
  [['physics', 'physic', 'phys'], ['phy']],
  [['chemistry', 'chem', 'che'], ['chm']],
  [['biology'], ['bio']],
  [['statistics', 'statistic', 'stat', 'stats'], ['sta']],
  [['computer', 'computing', 'comp', 'cs', 'cmp'], ['csc']],
  [['english', 'engl'], ['eng', 'gst']],
  [['accounting', 'accountancy', 'account', 'accounts', 'acct'], ['acc']],
  [['economics', 'economic', 'econs', 'econ'], ['eco']],
  [['business', 'biz'], ['bus', 'bam']],
  [['marketing', 'mktg'], ['mkt']],
  [['entrepreneurship', 'entrepreneur'], ['ent']],
]

const CODES = new Map()
for (const [words, codes] of SUBJECTS) for (const w of words) CODES.set(w, codes)

// Other ways to write one typed word, for the text search: "maths" -> ["mth"].
export function wordAlternatives(word) {
  return CODES.get(word.toLowerCase()) || []
}

// Course codes meant by what was typed, as a pattern for Postgres' ~*:
// "maths 102", "mth102" and "MTH-102 notes" all give mth + 102. The number
// must match exactly (102 is not 1020). Null when no code was typed.
export function courseCodePattern(raw) {
  const patterns = []
  for (const [, letters, digits] of raw.toLowerCase().matchAll(/(?<![a-z0-9])([a-z]{2,16})[\s\-_.]*(\d{3})(?!\d)/g)) {
    const codes = new Set([letters, ...wordAlternatives(letters)])
    patterns.push(`(${[...codes].join('|')})[ _.-]*${digits}`)
  }
  return patterns.length ? `(^|[^a-z])(${patterns.join('|')})([^0-9]|$)` : null
}
