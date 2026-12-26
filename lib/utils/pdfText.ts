import { createRequire } from 'module';

// pdf-parse v2 exports a PDFParse class; the v1 default-export function
// (`pdfParse(buffer)`) no longer exists. Kept behind createRequire because the
// package is a serverExternalPackage (see next.config.ts).
const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse') as typeof import('pdf-parse');

/** Extracts the plain text of every page of a PDF, pages joined in order. */
export async function extractPdfText(buffer: Buffer | Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    // No page markers: v2 appends '-- N of M --' per page by default, which would
    // make a scanned PDF without a text layer look non-empty.
    const result = await parser.getText({ pageJoiner: '' });
    return result.text;
  } finally {
    await parser.destroy();
  }
}
