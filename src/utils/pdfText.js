// Reads a PDF's saved details (Title, Author) and the text of its first
// pages, with pdfjs-dist (the reader the Reading Space and previews use).
// pdf-parse is not used: version 2 changed its API and every call failed.
// Never throws: { info: {}, text: '' } when the file can't be read.
import { fileURLToPath } from 'node:url'
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs'

GlobalWorkerOptions.workerSrc ||= import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')
const STANDARD_FONT_DATA_URL = fileURLToPath(import.meta.resolve('pdfjs-dist/standard_fonts/')) + '/'

export async function readPdf(buffer, { maxPages = 8 } = {}) {
  let task
  try {
    task = getDocument({ data: new Uint8Array(buffer), standardFontDataUrl: STANDARD_FONT_DATA_URL, verbosity: 0 })
    const doc = await task.promise
    const info = (await doc.getMetadata().catch(() => null))?.info || {}
    const parts = []
    for (let n = 1; n <= Math.min(doc.numPages, maxPages); n++) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      // A line break where the PDF ends a line, so paragraphs stay readable.
      parts.push(content.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join(''))
      page.cleanup()
    }
    return { info, text: parts.join('\n').replace(/[ \t]+/g, ' ').trim(), pages: doc.numPages }
  } catch {
    return { info: {}, text: '', pages: 0 }
  } finally {
    await task?.destroy().catch(() => {})
  }
}
