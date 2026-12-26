import { CardBrand, ConfirmedBillItem, NewBillMapping, ParsedBillItem } from '@/types';
import connectToDatabase from '../mongodb';
import Expense from '../models/Expense';
import { BillMapping } from '../models/BillMapping';
import { CardCycle } from '../models/CardCycle';
import { parseBillText, extractClosingDate, extractFullDueDate, billMappingKey } from '../utils/billUtils';
import { extractPdfText } from '../utils/pdfText';
import { getExpenseCategories } from '../utils/categoryUtils';
import { buildExpenseDocuments, insertDedupedExpenseDocuments } from './expenseService';
import { installmentKey, installmentKeyId } from '../utils/installmentKeys';
import { ApiError } from '../api/respond';

export interface ParseBillInput {
  buffer: Uint8Array;
  cardBrand: CardBrand;
  // An external caller's statement is not necessarily locked with the
  // operator's CPF, so the password is a parameter; PDF_KEY is only the default.
  password?: string;
}

export interface ImportBillInput {
  items: ConfirmedBillItem[];
  cardBrand: CardBrand;
  closingDate?: string | null;
  dueDate?: string | null;
  newMappings?: NewBillMapping[];
}

// The two skip reasons never collapse into one total: an unclassified row is a
// problem the caller must fix and retry, while an already-imported installment
// is the expected outcome of overlapping bills.
export interface ImportBillResult {
  imported: number;
  skippedInvalid: number;
  skippedExisting: number;
}

export interface ParseBillResult {
  items: ParsedBillItem[];
  cardBrand: CardBrand;
  closingDate: string | null;
  dueDate: string | null;
}

async function extractBillText(data: Uint8Array, password: string): Promise<string> {
  try {
    return await extractPdfText(data, password);
  } catch (err: unknown) {
    const isPasswordError =
      err instanceof Error &&
      (err.name === 'PasswordException' || err.message.toLowerCase().includes('password'));
    if (isPasswordError) {
      throw new ApiError('PDF_PASSWORD_REQUIRED', 'Senha do PDF incorreta');
    }
    throw err;
  }
}

// Flags rows matching an already-stored (date, value) pair. Advisory only —
// the caller decides what to do with `isPossibleDuplicate`.
async function markDuplicates(parsed: ParsedBillItem[]): Promise<ParsedBillItem[]> {
  await connectToDatabase();
  const dates = [...new Set(parsed.map(i => i.date))];
  const existing = (await Expense.find({ date: { $in: dates } })
    .select('date value')
    .lean()) as { date: string; value: number }[];
  const existingKeys = new Set(existing.map(e => `${e.date}|${e.value}`));
  return parsed.map(item => ({
    ...item,
    isPossibleDuplicate: existingKeys.has(`${item.date}|${item.value}`),
  }));
}

export async function parseBill({
  buffer,
  cardBrand,
  password,
}: ParseBillInput): Promise<ParseBillResult> {
  const rawText = await extractBillText(buffer, password ?? process.env.PDF_KEY ?? '');

  if (!rawText.trim()) {
    throw new ApiError('DOCUMENT_UNREADABLE', 'PDF não contém texto extraível.');
  }

  const parsed = await parseBillText(rawText, cardBrand);
  const closingDate = extractClosingDate(rawText, cardBrand);
  const dueDate = extractFullDueDate(rawText);
  const items = await markDuplicates(parsed);

  return { items, cardBrand, closingDate, dueDate };
}

export async function importBillItems({
  items,
  cardBrand,
  closingDate,
  dueDate,
  newMappings,
}: ImportBillInput): Promise<ImportBillResult> {
  await connectToDatabase();

  if (!cardBrand || !items?.length) {
    throw new ApiError('VALIDATION_FAILED', 'cardBrand e items são obrigatórios');
  }

  // Persist user-confirmed classifications so the next bill auto-classifies.
  if (newMappings?.length) {
    await Promise.all(
      newMappings.map(m =>
        BillMapping.updateOne(
          { description: billMappingKey(m.description) },
          { $set: { type: m.type, subtype: m.subtype } },
          { upsert: true }
        )
      )
    );
  }

  // Upsert the cycle first so buildExpenseDocuments derives effectiveDate from
  // the bill's actual closing date rather than the card's default.
  if (closingDate && dueDate) {
    const [year, month] = closingDate.split('-').map(Number);
    await CardCycle.findOneAndUpdate(
      { cardBrand, month, year },
      { closingDate: new Date(closingDate), dueDate: new Date(dueDate) },
      { upsert: true, new: true }
    );
  }

  const categories = await getExpenseCategories();
  const subtypesByType = new Map(categories.map(c => [c.name, new Set(c.subtypes)]));

  const result: ImportBillResult = { imported: 0, skippedInvalid: 0, skippedExisting: 0 };
  // How many rows of this statement already claimed each series (by its first
  // installment's key).
  const seriesSeen = new Map<string, number>();

  for (const item of items) {
    // The schema no longer enum-validates type, so this is the only guard: an
    // unclassified row, or one whose category was deleted, is skipped whole;
    // a subtype invalid for its type is dropped and the row still imports.
    const { type } = item;
    const validSubtypes = type === null ? undefined : subtypesByType.get(type);
    if (!validSubtypes || type === null) {
      result.skippedInvalid++;
      continue;
    }
    const subtype = item.subtype && validSubtypes.has(item.subtype) ? item.subtype : undefined;

    const isInstallment =
      item.installmentCurrent !== undefined &&
      item.installmentTotal !== undefined &&
      item.installmentTotal > 1;

    // Bill rows carry the per-installment amount, never the purchase total.
    const documents = await buildExpenseDocuments({
      name: item.description,
      value: item.value,
      type,
      subtype,
      paymentType: 'credit',
      cardBrand,
      date: item.date,
      installments: isInstallment ? item.installmentTotal : 1,
      valueIsTotal: false,
    });

    // Two identical parcelas on one statement are two purchases: the n-th of
    // them only counts as stored once n copies of its series exist.
    const seriesKey = installmentKey(documents[0]);
    let occurrence = 1;
    if (seriesKey) {
      const id = installmentKeyId(seriesKey);
      occurrence = (seriesSeen.get(id) ?? 0) + 1;
      seriesSeen.set(id, occurrence);
    }

    const { importedIds, skippedExisting } = await insertDedupedExpenseDocuments(documents, occurrence);
    result.imported += importedIds.length;
    result.skippedExisting += skippedExisting;
  }

  return result;
}
