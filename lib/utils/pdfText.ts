import path from 'path';

type TextItem = { str: string; transform: number[]; width: number };

// Coordinate-aware text reconstruction. Some statement PDFs are rendered glyph-by-glyph
// (each item is a single character), so the naive `item.str + ' '` join inserts a space
// between every letter and breaks the parsers. Instead, derive spacing from item geometry:
// insert a newline when y changes, and a space only when there is a real horizontal gap
// between consecutive items. This keeps glued glyphs as words while preserving the
// multi-space column separators (\s{2,}) the bill parsers rely on.
function reconstructPageText(items: TextItem[]): string {
  let out = '';
  let prevY: number | null = null;
  let prevEndX = 0;
  for (const it of items) {
    if (it.str === undefined || it.transform === undefined) continue;
    const x = it.transform[4];
    const y = it.transform[5];
    const w = it.width ?? 0;
    if (prevY === null) {
      out += it.str;
    } else if (Math.abs(y - prevY) > 2) {
      out += '\n' + it.str; // new line (y changed)
    } else {
      const gap = x - prevEndX;
      const charW = w && it.str.length ? w / it.str.length : 3;
      if (gap > charW * 0.5) {
        const n = Math.min(Math.max(1, Math.round(gap / charW)), 6);
        out += ' '.repeat(n) + it.str; // real gap → space(s)
      } else {
        out += it.str; // glued glyphs → no space
      }
    }
    prevY = y;
    prevEndX = x + w;
  }
  return out;
}

/**
 * Extracts the plain text of every page of a PDF, pages joined in order.
 *
 * The only PDF reader in the app, on purpose: in Node, pdfjs registers its worker
 * on `globalThis.pdfjsWorker`, so a second pdfjs version in the same process makes
 * whichever loads last fail every call with an API/Worker version mismatch.
 */
export async function extractPdfText(data: Uint8Array, password?: string): Promise<string> {
  // pdfjs-dist v5 legacy build ships ESM only; dynamic import is required for Node.js compatibility
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = pdfjsLib.getDocument({
    // pdfjs rejects a Node Buffer and may detach what it is given, so pass a copy.
    data: new Uint8Array(data),
    password,
    useWorkerFetch: false,
    standardFontDataUrl: `file://${path.join(process.cwd(), 'node_modules/pdfjs-dist/standard_fonts')}/`,
  });

  try {
    const pdf = await loadingTask.promise;
    const pageTexts: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      pageTexts.push(reconstructPageText(content.items as TextItem[]));
    }
    return pageTexts.join('\n');
  } finally {
    await loadingTask.destroy();
  }
}
