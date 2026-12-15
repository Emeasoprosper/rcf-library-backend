// Turns the names files arrive with into titles people can read. Used for
// every new title (app uploads, Bro Paul, free-book imports), so it only
// removes what is never part of a real title and leaves the words alone:
//   "1785157569864_0_MTH102_Idea_of_continuity.pdf" -> "MTH 102 Idea of continuity"
//   "Parenting With the Beatitudes  (Z-Library) (1)" -> "Parenting With the Beatitudes"
//   "43cb27_198a33a6a36747959a2f685fe3df4335" -> null (only a code, no name)

const EXTENSION = /\.(pdf|docx?|pptx?|epub|txt|mp3|m4a|wav|ogg|mp4|zip|jpe?g|png)$/i
// Sites that stamp their name on downloads.
const SITE = /[\s_([-]*(?<![\p{L}\d])(z-?library|z-?lib(\.org)?|pdf\s?drive(\.com)?|libgen(\.\w+)?|www\.\S+)(?![\p{L}\d])[\s_)\]]*(?=$|[([])/giu
// The same in brackets with anything else: "(z-library.sk, 1lib.sk, z-lib.sk)".
const SITE_BRACKETS = /\s*[([][^()[\]]*(?<![\p{L}\d])(z-?lib(rary)?|1lib|pdf\s?drive|libgen)(?![\p{L}\d])[^()[\]]*[)\]]/giu
// Added by phones and PDF tools, at the end or before the kind Bro Paul adds.
const TOOL_WORDS = /[\s_-]+((medium[\s_]+)?compressed|copy)(?=\s*$|\s+(lecture notes|past questions)$)/i
// "(1)", "(2)", " _1": the second download of the same file.
const COPY_NUMBER = /\s*\(\d\)\s*$|\s+_\d\s*$/

const isOnlyCode = (t) => /^[0-9a-f\s-]{16,}$/i.test(t) && /\d/.test(t)

export function cleanTitle(raw) {
  let t = String(raw || '').trim().replace(EXTENSION, '')
  for (let before = null; before !== t; ) {
    before = t
    t = t.replace(COPY_NUMBER, '').replace(SITE_BRACKETS, ' ').replace(SITE, ' ').replace(TOOL_WORDS, '').replace(/[\s_]+$/, '')
  }
  t = t
    .replace(/([\p{L}\d])_ (?=\S)/gu, '$1: ') // "Visions_ Is Jesus": a colon a file name can't hold
    .replace(/[\s_]+/g, ' ')
    .trim()
    .replace(/^\d{10,}(\s\d{1,2}(?=\s))?[\s-]*/, '') // download number in front
    .replace(/^[^\s-]+(-[^\s-]+){2,}$/, (w) => w.replace(/-/g, ' ')) // how-to-win-friends
    .replace(/\b([A-Z]{3})-?(\d{3})\b/g, '$1 $2') // MTH102 -> MTH 102
    // "TechniquesOfDifferentiation" -> "Techniques Of Differentiation"
    .replace(/\b\p{L}{12,}\b/gu, (w) => ((w.match(/\p{Ll}\p{Lu}/gu) || []).length >= 2 ? w.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2') : w))
    .trim()
  return !t || isOnlyCode(t) ? null : t
}
