import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPdfText } from '../lib/utils/pdfText';
import { parseReceiptFromPdf } from '../lib/services/receiptService';
import { parseBill } from '../lib/services/billService';
import { CardBrand } from '../types';

// Builds a minimal single-page PDF with one line of Helvetica text per entry.
function buildPdf(lines: string[]): Buffer {
  const content = lines
    .map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 20} Td (${line}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

test('extractPdfText returns the text of a PDF', async () => {
  const text = await extractPdfText(buildPdf(['SUPERMERCADO EXEMPLO LTDA', 'CNPJ 12.345.678/0001-90']));
  assert.match(text, /SUPERMERCADO EXEMPLO LTDA/);
  assert.match(text, /CNPJ 12\.345\.678\/0001-90/);
});

test('extractPdfText returns empty text for a PDF with no text layer', async () => {
  const text = await extractPdfText(buildPdf([]));
  assert.equal(text.trim(), '');
});

test('extractPdfText rejects a non-PDF buffer', async () => {
  await assert.rejects(extractPdfText(Buffer.from('not a pdf')));
});

// A PDF without text stops both services right after extraction, before GPT or the DB.
// Two pdfjs versions in one process would fail here with a version mismatch instead.
test('receipt and bill extraction work in the same process, in either order', async () => {
  const unreadable = { code: 'DOCUMENT_UNREADABLE' };
  const receipt = () => assert.rejects(parseReceiptFromPdf(buildPdf([])), unreadable);
  const bill = () =>
    assert.rejects(
      parseBill({ buffer: buildPdf([]), cardBrand: Object.values(CardBrand)[0], password: '' }),
      unreadable
    );
  await receipt();
  await bill();
  await receipt();
});
