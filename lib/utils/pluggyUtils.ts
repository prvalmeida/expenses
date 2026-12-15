import { PluggyTransactionApi } from '../pluggy/client';
import { billMappingKey, isPlausibleInstallment } from './billUtils';
import { MAX_INSTALLMENTS } from '../api/schemas/common';
import { addMonthsClamped, installmentDates } from './dateUtils';
import { InstallmentSeriesKey, installmentKeyId, sameInstallmentValue } from './installmentKeys';

// Collapses interior whitespace the way billMappingKey's normalizeDescription
// does (billUtils.ts), so a merchant description stays stable across syncs
// regardless of how Pluggy renders spacing.
function normalizeDescription(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

// "2026-08-14T03:00:00.000Z" -> "2026-08-14". Already-narrow values pass
// through untouched, so a connector that sends a bare date is fine too.
// Exported because rows staged before mapPluggyTransaction started narrowing
// `date` still hold a timestamp until migration 002 rewrites them, and the
// drift check in pluggyService must not read that as a changed date.
export function toIsoDate(raw: string): string {
  return (raw ?? '').split('T')[0];
}

function firstNonEmpty(...values: (string | null | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export interface PluggyRawFields {
  date: string;
  // Always in the ACCOUNT's currency (BRL) when Pluggy supplies the
  // conversion — see accountAmount. `currencyCode` names the currency of
  // `amount`, so it reads 'BRL' for a converted foreign purchase, and the
  // original foreign value survives in originalAmount/originalCurrencyCode.
  amount: number;
  currencyCode: string;
  originalAmount?: number;
  originalCurrencyCode?: string;
  descriptionRaw: string;
  description: string;
  merchantName?: string;
  pluggyCategory?: string;
  pluggyStatus: string;
  installmentCurrent?: number;
  installmentTotal?: number;
  purchaseDate?: string;
  paymentMethod?: string;
  raw: unknown;
}

// The functions in this file are the only place in the app that reads a raw
// Pluggy transaction field — centralizing the reads means a correction touches
// this file and nothing that consumes its output. The field names were
// verified against a live Caixa connection on 2026-09-07 (see client.ts).
export function mapPluggyTransaction(tx: PluggyTransactionApi): PluggyRawFields {
  const descriptionRaw = tx.description ?? '';
  const converted = accountAmount(tx);
  return {
    // Pluggy sends a full ISO timestamp; everything downstream treats
    // PluggyTransaction.date as YYYY-MM-DD — listPluggyTransactions paginates
    // by comparing it lexically against a cursor row's date, upsertTransaction
    // compares it against the stored value to detect post-import drift, and it
    // reaches Expense.date through buildExpenseDocuments. Storing the raw
    // timestamp would make the drift check fire on a re-read that only moved
    // the clock, and file the expense under a date the rest of the app cannot
    // match.
    date: toIsoDate(tx.date),
    // A foreign purchase is staged at its converted BRL value: Expense.value
    // is always reais, and staging the dollar amount imported a US$ 10
    // charge as R$ 10,00.
    amount: converted.amount,
    currencyCode: converted.currencyCode,
    ...(converted.originalAmount !== undefined && {
      originalAmount: converted.originalAmount,
      originalCurrencyCode: converted.originalCurrencyCode,
    }),
    descriptionRaw,
    description: normalizeDescription(descriptionRaw),
    // Both merchant name fields come back as empty strings on some rows, which
    // would otherwise store a blank merchantName rather than none.
    merchantName: firstNonEmpty(tx.merchant?.name, tx.merchant?.businessName),
    pluggyCategory: tx.category ?? undefined,
    pluggyStatus: tx.status ?? 'POSTED',
    installmentCurrent: tx.creditCardMetadata?.installmentNumber ?? undefined,
    installmentTotal: tx.creditCardMetadata?.totalInstallments ?? undefined,
    purchaseDate: tx.creditCardMetadata?.purchaseDate
      ? toIsoDate(tx.creditCardMetadata.purchaseDate)
      : undefined,
    paymentMethod: tx.paymentData?.paymentMethod ?? undefined,
    raw: tx,
  };
}

// Every Expense/Income the app stores is in reais; the linked accounts are
// Brazilian. Read as a constant rather than off PluggyAccount because the
// account payload's currency field was never verified live, and a guess here
// would decide whether a foreign charge gets converted at all.
export const ACCOUNT_CURRENCY = 'BRL';

export interface AccountAmount {
  amount: number;
  currencyCode: string;
  originalAmount?: number;
  originalCurrencyCode?: string;
}

// `tx.amount` is in tx.currencyCode, which on a purchase abroad is the
// merchant's currency, not the card's. Pluggy carries the card-currency value
// in amountInAccountCurrency (same sign as amount). When a foreign row lacks
// that conversion the raw amount is returned UNCONVERTED with its foreign
// currencyCode, and deriveStaging turns that into an anomaly — importing a
// dollar figure as reais is exactly the bug this exists to prevent.
export function accountAmount(
  tx: Pick<PluggyTransactionApi, 'amount' | 'currencyCode' | 'amountInAccountCurrency'>
): AccountAmount {
  const currency = (tx.currencyCode ?? ACCOUNT_CURRENCY).toUpperCase();
  if (currency === ACCOUNT_CURRENCY) return { amount: tx.amount, currencyCode: ACCOUNT_CURRENCY };
  const converted = tx.amountInAccountCurrency;
  if (typeof converted !== 'number' || !Number.isFinite(converted)) {
    return { amount: tx.amount, currencyCode: currency };
  }
  return {
    amount: converted,
    currencyCode: ACCOUNT_CURRENCY,
    originalAmount: tx.amount,
    originalCurrencyCode: currency,
  };
}

export type PluggyDirection = 'outflow' | 'inflow';

export interface DirectionResult {
  direction?: PluggyDirection;
  anomalyReason?: string;
}

// tx.type is the primary signal; the sign of `amount` is a cross-check, not a
// fallback. When the two disagree the row is written status: 'anomaly' rather
// than guessed — a sign error would turn an income into an expense, and there
// is no cheap way to notice that later.
//
// The cross-check is account-kind aware because Pluggy's sign convention is
// NOT uniform, as observed on live Caixa accounts:
//
//   CREDIT (card):  a purchase is  type=DEBIT,  amount POSITIVE  (NETFLIX 44.9)
//                   a refund is    type=CREDIT, amount NEGATIVE  (AJUSTE CRED -0.05)
//   BANK (account): a payment is   type=DEBIT,  amount NEGATIVE  (BOLETO -516.91)
//                   a deposit is   type=CREDIT, amount POSITIVE  (CRED PIX 6400)
//
// On a card statement the amount is the size of the charge against the bill,
// so an outflow reads positive; on an account it is the effect on the balance.
// Treating BANK's convention as universal made every single card purchase an
// anomaly — 71 of 86 rows in production — so no card expense could ever be
// imported.
//
// The account is REQUIRED: without it the sign carries no meaning, and an
// optional parameter would let a future caller silently apply the BANK
// convention to a card — re-arming the exact bug this fixes.
export function deriveDirection(
  tx: Pick<PluggyTransactionApi, 'type' | 'amount'>,
  account: Pick<PluggyAccountLike, 'kind'>
): DirectionResult {
  const byType: PluggyDirection | undefined =
    tx.type === 'DEBIT' ? 'outflow' : tx.type === 'CREDIT' ? 'inflow' : undefined;
  // A card outflow is positive; an account outflow is negative.
  const outflowIsPositive = account.kind === 'CREDIT';
  // A zero amount carries no sign, so it cross-checks nothing: reading `0 > 0`
  // as an inflow made a zero-value CREDIT row on a card — a fully annulled
  // estorno, which Caixa does emit — disagree with tx.type and stage as an
  // anomaly. Defer to tx.type, and consult the sign only when there is one.
  const bySign: PluggyDirection | undefined =
    tx.amount === 0
      ? undefined
      : outflowIsPositive
        ? tx.amount > 0
          ? 'outflow'
          : 'inflow'
        : tx.amount < 0
          ? 'outflow'
          : 'inflow';

  if (byType && bySign && byType !== bySign) {
    return {
      anomalyReason:
        `tx.type (${tx.type}) e o sinal do valor (${tx.amount}) discordam sobre a direção ` +
        `da transação em uma conta ${account.kind}.`,
    };
  }
  const direction = byType ?? bySign;
  if (!direction) {
    // Neither signal resolved: an unknown tx.type on a zero-amount row.
    return {
      anomalyReason:
        `Não foi possível determinar a direção da transação em uma conta ${account.kind}: ` +
        `tx.type (${tx.type ?? 'ausente'}) não resolve e o valor (${tx.amount}) não tem sinal.`,
    };
  }
  return { direction };
}

export interface PluggyAccountLike {
  // Narrowed to the PluggyAccount schema's own enum: the sign convention in
  // deriveDirection branches on this, and a plain `string` would let anything
  // that is not 'CREDIT' silently take the BANK branch.
  kind: 'BANK' | 'CREDIT';
  cardBrand?: string | null;
  defaultPaymentType?: string | null;
}

export interface DerivedPaymentType {
  paymentType: string;
  cardBrand?: string;
}

const TRANSFER_METHODS = new Set(['TED', 'DOC', 'TRANSFER']);

// The ladder from the plan, first match wins. Voucher types
// (food-voucher/meal-voucher/fuel-voucher) are never derivable from Pluggy and
// are only ever set by hand in the review screen.
export function derivePaymentType(
  tx: Pick<PluggyTransactionApi, 'paymentData'>,
  account: PluggyAccountLike
): DerivedPaymentType {
  if (account.kind === 'CREDIT') {
    return { paymentType: 'credit', cardBrand: account.cardBrand ?? undefined };
  }

  const method = tx.paymentData?.paymentMethod ?? undefined;
  if (method === 'PIX') return { paymentType: 'pix' };
  if (method && TRANSFER_METHODS.has(method)) return { paymentType: 'debit' };
  if (method === 'BOLETO') return { paymentType: 'debit' };

  return { paymentType: account.defaultPaymentType ?? 'debit' };
}

export interface DerivedInstallments {
  current: number;
  total: number;
}

// Pluggy's installment metadata is far more trustworthy than the Caixa bill
// parser's regex guess, but it still goes through the exact same plausibility
// guard (isPlausibleInstallment, exported from billUtils.ts — re-implementing
// it here would be the duplication CLAUDE.md forbids) and the same
// MAX_INSTALLMENTS bound: one bad row must not expand into thousands of
// documents.
export function deriveInstallments(fields: {
  installmentCurrent?: number;
  installmentTotal?: number;
}): DerivedInstallments | undefined {
  const { installmentCurrent: current, installmentTotal: total } = fields;
  if (current === undefined || total === undefined) return undefined;
  if (!isPlausibleInstallment(current, total)) return undefined;
  if (total > MAX_INSTALLMENTS) return undefined;
  return { current, total };
}

export interface ShouldIgnoreContext {
  // accountId of every currently-linked PluggyAccount (any status), so an own
  // transfer can be recognized even when the counterparty leg belongs to a
  // disabled account.
  linkedAccountIds: ReadonlySet<string>;
}

export interface IgnoreRuleInput {
  tx: PluggyTransactionApi;
  account: PluggyAccountLike;
  direction: PluggyDirection;
  context: ShouldIgnoreContext;
}

export interface IgnoreRule {
  id: string;
  reason: string;
  test: (input: IgnoreRuleInput) => boolean;
}

// Description patterns vary by bank; matched loosely on purpose — missing one
// leaves a row in review (safe), matching one wrongly hides a real
// transaction (not safe), so a false negative is the failure to prefer.
const CARD_BILL_PATTERNS = [
  /PAGAMENTO\s+FATURA/i,
  /PAGTO\s+CART[AÃ]O/i,
  /PAGAMENTO\s+DE\s+CART[AÃ]O/i,
  /PAGAMENTO\s+CART[AÃ]O/i,
];

// A CPF/CNPJ as bare digits, from either shape Pluggy uses: the SDK types
// documentNumber as a string, but the live payload sends `{ type, value }`
// with the punctuation in ("006.849.320-75"). Comparing that object against
// the env's strings never matched, so the own-transfer rule was dead in
// production. Anything shorter than a CPF (11 digits) is not a document.
export function documentDigits(doc: unknown): string | undefined {
  const value =
    typeof doc === 'string' ? doc : typeof doc === 'object' && doc !== null ? (doc as { value?: unknown }).value : undefined;
  if (typeof value !== 'string') return undefined;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 11 ? digits : undefined;
}

// Normalized the same way, so "006.849.320-75" in the env works too.
function ownDocumentsFromEnv(): Set<string> {
  const raw = process.env.PLUGGY_OWN_DOCUMENTS ?? '';
  return new Set(
    raw
      .split(',')
      .map(s => documentDigits(s.trim()))
      .filter((d): d is string => d !== undefined)
  );
}

// The double-counting guard (plan step 10) — the highest-risk correctness item
// in the integration. A plain array, not a switch, so `statusReason` can name
// the rule that fired and the review screen can offer a one-click un-ignore
// per rule rather than one undifferentiated "ignored" bucket.
export const PLUGGY_IGNORE_RULES: IgnoreRule[] = [
  {
    id: 'credit-inflow',
    reason: 'Entrada em conta de cartão de crédito (pagamento de fatura ou estorno) — não é renda.',
    test: ({ account, direction }) => account.kind === 'CREDIT' && direction === 'inflow',
  },
  {
    id: 'card-bill-payment',
    reason: 'Pagamento de fatura de cartão — as compras já entram pela conta de crédito.',
    test: ({ account, direction, tx }) =>
      account.kind === 'BANK' &&
      direction === 'outflow' &&
      CARD_BILL_PATTERNS.some(pattern => pattern.test(tx.description ?? '')),
  },
  {
    id: 'own-transfer',
    reason: 'Transferência entre contas da própria família.',
    // Only the COUNTERPARTY side is checked, never both: the account holder's
    // own document is one leg of virtually every transaction (receiver on an
    // inflow, payer on an outflow) and is exactly what PLUGGY_OWN_DOCUMENTS
    // contains, so checking both legs would ignore a plain salary/PIX-in as
    // if it were a transfer. The transfer itself is still caught because it
    // posts as an outflow row on one linked account and an inflow row on the
    // other, each of which has the *other* household account as counterparty.
    //
    // The document check runs on OUTFLOWS only. Money sent to an own CPF left
    // for another own account and is not spending. Money arriving FROM an own
    // CPF is not safely a transfer: the monthly salary reaches the Caixa
    // account by TED with the holder's own CPF as payer (salary-account
    // portability), and ignoring it would drop the income silently. Those
    // inflows stay in review; the linked-account check below still covers
    // both directions.
    test: ({ tx, direction, context }) => {
      if (direction === 'outflow') {
        const receiverDoc = documentDigits(tx.paymentData?.receiver?.documentNumber);
        if (receiverDoc && ownDocumentsFromEnv().has(receiverDoc)) return true;
      }

      const counterpartyAccountId =
        direction === 'outflow'
          ? (tx.paymentData?.receiver?.accountId ?? undefined)
          : (tx.paymentData?.payer?.accountId ?? undefined);
      return !!counterpartyAccountId && context.linkedAccountIds.has(counterpartyAccountId);
    },
  },
];

export interface IgnoreOutcome {
  ignored: boolean;
  ruleId?: string;
  reason?: string;
}

// A Pluggy row's date is the POSTING date of the one installment it
// represents, not the original purchase date — buildExpenseDocuments walks
// forward from `date` treating it as installment 1, so a mid-series row must
// be anchored to the purchase before being passed in.
//
// Pluggy reports the real thing on card rows (creditCardMetadata.purchaseDate)
// and that is exactly what Expense.date means in this app — "the purchase
// date, when you decided to spend" — so it wins whenever it is present, for
// installment and single-charge rows alike. The month arithmetic below is the
// fallback for the rows (and connectors) that omit it: back off by
// (installmentCurrent - 1) months, which addMonthsClamped handles for a
// negative offset and clamps a day-31 anchor to the target month's last valid
// day. That fallback reconstructs a purchase *month*, not a calendar day —
// e.g. a 4/4 parcela posted 2026-08-14 whose real purchase was 2026-04-23
// reconstructs as 2026-05-14, three weeks and a month off.
//
// A reported purchaseDate is only trusted when it is not AFTER the posting
// date: a card charge cannot post before it happens, so a later value is bad
// upstream data, and taking it would file the expense in a future month.
export function anchorPurchaseDate(
  row: { date: string; purchaseDate?: string | null },
  installments?: { current: number }
): string {
  const reported = reportedPurchaseDate(row);
  if (reported) return reported;

  if (!installments) return row.date;
  return impliedSeriesAnchor(row.date, installments.current);
}

// The reported purchase date, when it is usable. Both values are YYYY-MM-DD,
// so the lexical comparison is a date comparison.
export function reportedPurchaseDate(row: {
  date: string;
  purchaseDate?: string | null;
}): string | undefined {
  const reported = row.purchaseDate?.trim();
  return reported && reported <= row.date ? reported : undefined;
}

export interface InstallmentPlan {
  // The anchor handed to buildExpenseDocuments as `date`.
  date: string;
  // How many expense rows the purchase expands into.
  installments: number;
  // Whether the expansion is an installment group — the only kind of row the
  // stored-series probe (installmentSeriesKeys) looks up.
  isGroup: boolean;
}

export type InstallmentPlanResult = { plan: InstallmentPlan } | { reason: string };

// Resolves "how many expenses does this staged row become, dated when" — the
// single source of truth for both import paths (autoImportExpenses and
// importStagedExpense), which previously carried the same guard twice.
//
// `installmentCurrent` is only needed for the month-arithmetic fallback in
// anchorPurchaseDate. When Pluggy reports a usable purchaseDate the anchor and
// the total together determine the whole series, so a row with a good
// purchaseDate but a missing or implausible installmentNumber is expandable
// and must not be parked as pending.
export function resolveInstallmentPlan(row: {
  date: string;
  purchaseDate?: string | null;
  installmentCurrent?: number | null;
  installmentTotal?: number | null;
}): InstallmentPlanResult {
  const total = row.installmentTotal ?? undefined;
  if (total === undefined || total <= 1) {
    return { plan: { date: anchorPurchaseDate(row), installments: 1, isGroup: false } };
  }

  if (total > MAX_INSTALLMENTS) {
    return {
      reason: `Parcelamento com ${total} parcelas acima do limite de ${MAX_INSTALLMENTS}.`,
    };
  }

  const installments = deriveInstallments({
    installmentCurrent: row.installmentCurrent ?? undefined,
    installmentTotal: total,
  });
  if (installments) {
    return {
      plan: { date: anchorPurchaseDate(row, installments), installments: total, isGroup: true },
    };
  }

  const reported = reportedPurchaseDate(row);
  if (reported) {
    return { plan: { date: reported, installments: total, isGroup: true } };
  }

  return {
    reason:
      'Parcela sem número de parcela atual plausível e sem data de compra — não é possível ancorar a data de compra.',
  };
}

// The row shape the series helpers read.
export interface SeriesRow {
  amount: number;
  date: string;
  purchaseDate?: string | null;
  installmentCurrent?: number | null;
  installmentTotal?: number | null;
  paymentType?: string | null;
  cardBrand?: string | null;
}

// The installments a staged credit row would expand into, keyed for the
// "series already stored?" probe — or undefined when the row is not an
// expandable credit installment group. The key carries no description (see
// installmentKeys.ts), so it identifies a series up to identical purchases;
// seriesOccurrence tells those apart.
export function installmentSeriesKeys(row: SeriesRow): InstallmentSeriesKey[] | undefined {
  if (row.paymentType !== 'credit' || !row.cardBrand) return undefined;
  const resolved = resolveInstallmentPlan(row);
  if ('reason' in resolved || !resolved.plan.isGroup) return undefined;
  const { plan } = resolved;
  return seriesKeysAt(Math.abs(row.amount), row.cardBrand, plan.date, plan.installments);
}

function seriesKeysAt(value: number, cardBrand: string, anchor: string, total: number): InstallmentSeriesKey[] {
  return installmentDates(anchor, total).map((date, i) => ({
    value,
    date,
    cardBrand,
    installment: i + 1,
    totalInstallments: total,
  }));
}

// How far before a row's posting date the stored copy of its own installment
// may be dated. An installment posts on the statement of the cycle its date
// falls in, so the gap is at most about one billing cycle (29 days on live
// Caixa rows); the slack absorbs a hand-entered purchase date a few days off.
export const OWN_INSTALLMENT_WINDOW_DAYS = 45;

function shiftDays(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().split('T')[0];
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

export interface OwnInstallmentProbe {
  value: number;
  cardBrand: string;
  installment: number;
  totalInstallments: number;
  dateFrom: string;
  dateTo: string;
}

// The stored expenses that could be this row's own installment, as a query —
// only for a row the plan cannot anchor on a real day. installmentSeriesKeys
// anchors on resolveInstallmentPlan, which for a row without a usable
// purchaseDate is the posting date backed off by whole months — a reconstructed
// month, not the purchase day — so a series stored on its real dates (fatura
// PDF, receipt import, the form) never matched it and the row came back to
// Revisar every month. The row's own position (installmentCurrent) dated inside
// the window before its posting date finds that series wherever it starts;
// probedSeriesKeys turns each hit back into a whole series to check.
//
// A row WITH a usable purchaseDate gets undefined: its exact anchor is the real
// day, and a window around it would only find other, identical purchases.
export function ownInstallmentProbe(row: SeriesRow): OwnInstallmentProbe | undefined {
  if (row.paymentType !== 'credit' || !row.cardBrand) return undefined;
  if (reportedPurchaseDate(row)) return undefined;
  const installments = deriveInstallments({
    installmentCurrent: row.installmentCurrent ?? undefined,
    installmentTotal: row.installmentTotal ?? undefined,
  });
  if (!installments) return undefined;

  // Rows staged before migration 002 still hold a full timestamp.
  const posted = toIsoDate(row.date);
  return {
    value: Math.abs(row.amount),
    cardBrand: row.cardBrand,
    installment: installments.current,
    totalInstallments: installments.total,
    dateFrom: shiftDays(posted, -OWN_INSTALLMENT_WINDOW_DAYS),
    dateTo: posted,
  };
}

// The candidate series a probe's hits imply: one key list per distinct anchor,
// each to be checked whole (every installment stored, not just the one hit).
export function probedSeriesKeys(probe: OwnInstallmentProbe, hitDates: string[]): InstallmentSeriesKey[][] {
  const anchors = [...new Set(hitDates.map(date => impliedSeriesAnchor(date, probe.installment)))];
  return anchors.map(anchor => seriesKeysAt(probe.value, probe.cardBrand, anchor, probe.totalInstallments));
}

// The series anchor (installment 1's date) a stored installment implies. A
// series anchored on a day its later months lack (the 31st) is clamped forward
// and reads back a few days early here — the exact probe then misses and the
// row stays in review, the safe direction.
export function impliedSeriesAnchor(storedDate: string, installment: number): string {
  return addMonthsClamped(storedDate, -(installment - 1)).toISOString().split('T')[0];
}

// Which of several identical purchases (same card, value, purchase date and
// installment count) `row` is, 1-based, given the staged rows that already
// left the queue (imported, or skipped as already stored). Each identical
// purchase posts its own row every month, so the resolved rows of the same
// series posted in `row`'s month are the purchases already accounted for, and
// `row` is the next one. Rows posted in another month are the same purchases'
// other installments, not more purchases — the posting month tells them apart
// even on rows that carry no installmentCurrent, which installmentCurrent
// itself could not.
export function seriesOccurrence(row: SeriesRow, resolved: SeriesRow[]): number {
  const own = installmentSeriesKeys(row)?.[0];
  if (!own) return 1;
  const ownId = installmentKeyId(own);
  const month = row.date.slice(0, 7);
  const earlier = resolved.filter(other => {
    if (other.date.slice(0, 7) !== month) return false;
    const key = installmentSeriesKeys(other)?.[0];
    return key !== undefined && installmentKeyId(key) === ownId;
  });
  return earlier.length + 1;
}

// --- is this row's series already stored? ---------------------------------
//
// The key carries no description, so "stored" is always a count: as many
// stored copies as there are staged rows with a claim on them. The two sides of
// that comparison must identify a purchase the same way, or a copy belonging to
// one row is counted for another.
//
// - A row with a usable purchaseDate is identified exactly: its copies are the
//   series at its plan anchor, its claimants the resolved rows seriesOccurrence
//   counts (same series, same posting month).
// - A row without one is identified by its window (ownInstallmentProbe): its
//   copies are the complete series whose installment at the row's position is
//   dated inside the window, and its claimants are the other rows that could
//   own one of those same series — any staged row at the same position whose
//   own window overlaps, or a purchaseDate row whose installment at that
//   position falls inside it. Two windows a month apart overlap, so two
//   identical purchases on consecutive statements claim each other's series:
//   the evidence is ambiguous and the row stays in review.

// The staged statuses that can hold a claim on a stored series.
export const CLAIMANT_STATUSES = ['pending', 'imported', 'skipped_existing'];

export interface ClaimantRow extends SeriesRow {
  status: string;
}

// The staged rows that could claim the same stored series as `row`, as a query:
// outflows of the same card, value (give or take a cent) and installment count,
// in the same pluggyStatus as `row`.
//
// Same status, not POSTED only: on the live connectors almost every card row
// stays PENDING for good (the open fatura's rows drop out of the fetch window
// before Pluggy ever posts them), so a POSTED-only rule left PENDING rows with
// no claimants at all — two identical purchases on one statement both took the
// single stored copy. Restricting to the row's own status still keeps the case
// the POSTED rule was for: a row resolved while PENDING that Pluggy re-posts as
// POSTED under a new id is the same purchase, not a second one, and the status
// change is what tells them apart.
export function seriesClaimantFilter(row: SeriesRow & { pluggyId: string; pluggyStatus: string }) {
  return {
    pluggyId: { $ne: row.pluggyId },
    status: { $in: CLAIMANT_STATUSES },
    pluggyStatus: row.pluggyStatus,
    direction: 'outflow',
    cardBrand: row.cardBrand,
    amount: { $gte: row.amount - 0.015, $lte: row.amount + 0.015 },
    installmentTotal: row.installmentTotal,
  };
}

// The rows skipImportedSeries checks: every credit installment still in review,
// PENDING included. Marking a row skipped_existing imports nothing, so the
// "a PENDING row can still change or vanish" rule that keeps auto-import on
// POSTED rows does not apply — and with the live connectors leaving card rows
// PENDING, a POSTED-only pass let every month of a stored series back into
// Revisar.
export const SKIPPABLE_SERIES_FILTER = {
  status: 'pending',
  direction: 'outflow',
  paymentType: 'credit',
  installmentTotal: { $gt: 1 },
} as const;

export interface SeriesClaimants {
  // Rows that already left the queue — each one either booked a copy or
  // was matched to one.
  resolved: number;
  // Rows still in review that could own one of the same copies.
  pending: number;
}

// `others` are the staged rows seriesClaimantFilter returns for `row`.
export function seriesClaimants(row: SeriesRow, others: ClaimantRow[]): SeriesClaimants {
  const resolvedRows = others.filter(other => other.status === 'imported' || other.status === 'skipped_existing');
  const probe = ownInstallmentProbe(row);
  if (!probe) return { resolved: seriesOccurrence(row, resolvedRows) - 1, pending: 0 };

  const claimants = { resolved: 0, pending: 0 };
  for (const other of others) {
    if (!claimsProbedSeries(other, probe)) continue;
    if (other.status === 'pending') claimants.pending++;
    else if (other.status === 'imported' || other.status === 'skipped_existing') claimants.resolved++;
  }
  return claimants;
}

function claimsProbedSeries(other: SeriesRow, probe: OwnInstallmentProbe): boolean {
  if (other.cardBrand !== probe.cardBrand || other.installmentTotal !== probe.totalInstallments) return false;
  if (!sameInstallmentValue(Math.abs(other.amount), probe.value)) return false;

  const reported = reportedPurchaseDate(other);
  // A row at another position is another month of a purchase — possibly this
  // very one — so it never competes for the same installment.
  if (other.installmentCurrent != null && other.installmentCurrent !== probe.installment) return false;
  if (reported) {
    const atPosition = addMonthsClamped(reported, probe.installment - 1).toISOString().split('T')[0];
    return atPosition >= probe.dateFrom && atPosition <= probe.dateTo;
  }
  if (other.installmentCurrent == null) return false;
  return daysBetween(toIsoDate(other.date), probe.dateTo) <= OWN_INSTALLMENT_WINDOW_DAYS;
}

export type SeriesVerdict = 'stored' | 'doubt' | 'absent';

export interface StoredSeriesEvidence {
  // Complete stored copies of the series the row identifies.
  copies: number;
  // Stored installments at the row's position the row could be, complete
  // series or not (equal to `copies` for an exactly anchored row).
  hits: number;
  claimants: SeriesClaimants;
}

// The single decision both the review pass and the importers take.
//
// 'automatic' (skipImportedSeries, autoImportExpenses — no human in the loop):
// stored only when there are enough copies for every claimant, pending ones
// included, since nothing yet says which of them owns which copy. A row that
// might be one of the stored series but cannot be told apart is 'doubt' — left
// in review rather than booked a second time or silently cleared.
//
// 'manual' (importStaged — the reviewer is resolving rows one by one): only
// the rows already resolved have taken a copy, so the row is stored when one
// is left over for it.
export function storedSeriesVerdict(evidence: StoredSeriesEvidence, mode: 'automatic' | 'manual'): SeriesVerdict {
  const needResolved = 1 + evidence.claimants.resolved;
  const need = mode === 'manual' ? needResolved : needResolved + evidence.claimants.pending;
  if (evidence.copies >= need) return 'stored';
  if (mode === 'automatic' && evidence.hits >= needResolved) return 'doubt';
  return 'absent';
}

export function shouldIgnore(
  tx: PluggyTransactionApi,
  account: PluggyAccountLike,
  direction: PluggyDirection,
  context: ShouldIgnoreContext
): IgnoreOutcome {
  for (const rule of PLUGGY_IGNORE_RULES) {
    if (rule.test({ tx, account, direction, context })) {
      return { ignored: true, ruleId: rule.id, reason: rule.reason };
    }
  }
  return { ignored: false };
}

// The fetch window for one account: `from = max(connectedAt, lastSyncedAt −
// overlapDays)`, `to = today`. Card transactions post late and a PENDING row
// can still change, so the window re-covers the last few days rather than
// starting exactly where the previous sync left off. `connectedAt` is the
// user-chosen start date (PluggyConfig) — nothing dated before it is fetched.
// An absent `lastSyncedAt` (never synced, or reset because the start date moved
// earlier — see pluggyService.updateAccountLink) reads from `connectedAt`.
export function computeSyncWindow(
  account: { connectedAt: string; lastSyncedAt?: Date | null },
  overlapDays: number,
  now: Date = new Date()
): { from: string; to: string } {
  const to = now.toISOString().split('T')[0];
  if (!account.lastSyncedAt) return { from: account.connectedAt, to };

  const overlapMs = overlapDays * 24 * 60 * 60 * 1000;
  const overlapFrom = new Date(account.lastSyncedAt.getTime() - overlapMs).toISOString().split('T')[0];
  // ISO YYYY-MM-DD strings compare correctly lexically, so this is just `max`.
  const from = overlapFrom > account.connectedAt ? overlapFrom : account.connectedAt;
  return { from, to };
}

// --- the suggestion pass (pluggyService.suggestStagedCategories) ----------

export type SuggestionSource = 'history' | 'ai';

export interface SuggestionAnswer {
  type: string;
  subtype?: string;
}

// The distinct, order-stable description lists to classify, per direction.
// Deduping is the point: a staged month routinely holds several rows of the
// same merchant (installments, repeated charges) and they are one
// classification each — the history lookup and the model call are both
// per-description, never per-row. The two directions dedupe independently:
// a merchant appearing as an outflow and as a refund inflow is classified
// against two different category lists, so neither occurrence may suppress
// the other. An empty description carries nothing to classify and is never
// sent.
export function suggestionBatch(
  rows: { direction: PluggyDirection; description: string }[]
): { expenses: string[]; incomes: string[] } {
  const seenExpenses = new Set<string>();
  const seenIncomes = new Set<string>();
  const expenses: string[] = [];
  const incomes: string[] = [];

  for (const row of rows) {
    if (!row.description.trim()) continue;
    if (row.direction === 'outflow') {
      if (!seenExpenses.has(row.description)) {
        seenExpenses.add(row.description);
        expenses.push(row.description);
      }
    } else if (!seenIncomes.has(row.description)) {
      seenIncomes.add(row.description);
      incomes.push(row.description);
    }
  }

  return { expenses, incomes };
}

// Filters answers (from history or the model) down to pairs that still exist
// in the live category list — the same rule validateExpensePair applies at
// import time, applied BEFORE anything is stored as a suggestion, so a
// hallucinated or renamed-away category never prefills a select the confirm
// gate would then reject. The type must match a category to survive; the
// subtype survives only when it is listed under that type, otherwise the
// answer degrades to the type alone — which is exactly how an income answer
// with a spurious subtype behaves, since income categories have no subtypes.
export function validSuggestionAnswers(
  answers: Record<string, unknown>,
  categories: { name: string; subtypes: string[] }[]
): Record<string, SuggestionAnswer> {
  const valid: Record<string, SuggestionAnswer> = {};

  for (const [description, answer] of Object.entries(answers)) {
    if (typeof answer !== 'object' || answer === null) continue;
    const { type, subtype } = answer as { type?: unknown; subtype?: unknown };
    if (typeof type !== 'string') continue;

    const category = categories.find(c => c.name === type);
    if (!category) continue;

    if (typeof subtype === 'string' && category.subtypes.includes(subtype)) {
      valid[description] = { type, subtype };
    } else {
      valid[description] = { type };
    }
  }

  return valid;
}

// Whether the automatic sync may book an account's outflows with no human in
// the loop. Only card accounts: a card row's description names the merchant
// ("NETFLIX"), so a BillMapping keyed by description is a merchant mapping. A
// bank row's description names the payment method ("PAGAMENTO DE BOLETO",
// "DEB PIX CHAVE") and is shared by every payee, so one learned mapping booked
// the school, the insurer and the court fee under the same category. Bank
// outflows therefore always stop in review, pre-filled by the suggestion pass.
export function autoImportsExpenses(account: Pick<PluggyAccountLike, 'kind'>): boolean {
  return account.kind === 'CREDIT';
}

// Bank descriptions (billMappingKey form) that name the payment method, not
// the payee. Each one is shared by every payee, so neither a BillMapping nor
// a description-history/model suggestion may be keyed on it — even on a row
// whose receiver data is missing.
export const GENERIC_BANK_DESCRIPTIONS = ['pagamento de boleto', 'deb pix chave'];

export function isGenericBankDescription(description: string): boolean {
  return GENERIC_BANK_DESCRIPTIONS.includes(billMappingKey(description));
}

// The payee of an outflow, as a stable key for the payee history in the
// suggestion pass: the receiver's CPF/CNPJ (digits only), else its name.
// Both documentNumber shapes are read (documentDigits).
export function receiverKey(raw: unknown): string | undefined {
  const receiver = (raw as { paymentData?: { receiver?: unknown } | null } | null)?.paymentData?.receiver as
    | { documentNumber?: unknown; name?: unknown }
    | null
    | undefined;
  if (!receiver) return undefined;

  const digits = documentDigits(receiver.documentNumber);
  if (digits) return `doc:${digits}`;

  if (typeof receiver.name === 'string') {
    // Folded like the model-answer matching (accents, case, spacing), so the
    // same payee spelled "JOÃO" on one payment and "JOAO" on the next keeps
    // one history.
    const name = receiver.name
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
    if (name) return `name:${name}`;
  }
  return undefined;
}
