// Renders the daily Telegram message. Pure and dependency-free on purpose: the
// daily job runs with no agent, so this string IS the deliverable — and it is
// the one place the "R$ 42,90" house format must not drift.

import { formatBRL } from '../../lib/utils/money';

export interface DigestExpenseLike {
  name: string;
  value: number;
  date: string;
  type: string;
  subtype?: string | null;
}

export interface DigestIncomeLike {
  name: string;
  value: number;
  date: string;
}

export interface DigestLike {
  /** Full counts; the lists may be capped for display. */
  counts?: { expenses: number; incomes: number };
  expenses: DigestExpenseLike[];
  incomes: DigestIncomeLike[];
  totals: { expenses: number; incomes: number };
  pending: { count: number; total: number };
  anomalies: number;
}

export interface SyncAccountLike {
  accountId?: string;
  /** The account's connection: a broken connection already explains its accounts' failures. */
  itemId?: string;
  name?: string;
  error?: string;
}

export interface SyncItemLike {
  itemId?: string;
  label?: string;
  status?: string;
}

export interface SyncLike {
  accounts?: SyncAccountLike[];
  items?: SyncItemLike[];
}

export interface DigestMessageInput {
  /** `YYYY-MM-DD` — the day the message reports on. */
  today: string;
  digest: DigestLike;
  /** The POST /pluggy/sync body, when the job ran the sync itself. */
  sync?: SyncLike | null;
  /** The sync answered `{ locked: true }`: another run holds the lock. */
  locked?: boolean;
  /** The sync request itself failed (HTTP error, timeout): one plain warning line, the detail goes to stderr. */
  syncError?: string | null;
  /** Month total by fluxo de caixa, for the "where the month stands" line. */
  monthToDate?: number | null;
  maxExpenses?: number;
  maxIncomes?: number;
}

const DEFAULT_MAX_EXPENSES = 15;
const DEFAULT_MAX_INCOMES = 5;

// What each Pluggy item status that needs a human means, in plain words: the
// raw code tells the user nothing about what to do. The keys ARE the set of
// broken statuses — one list, so a status cannot be alerted without a message.
// OUTDATED and WAITING_USER_ACTION (act in Meu Pluggy) are as actionable as
// LOGIN_ERROR. WAITING_USER_INPUT is NOT: it is the transient MFA prompt during
// an update (pluggy-node src/types/item.ts), healthy like UPDATED/UPDATING —
// alerting on it would train the user to ignore the notice.
const ITEM_STATUS_MESSAGES: Readonly<Record<string, string>> = {
  LOGIN_ERROR: 'o acesso ao banco expirou, reconecte no Meu Pluggy',
  WAITING_USER_ACTION: 'precisa de uma ação sua no Meu Pluggy',
  OUTDATED: 'a conexão parou de atualizar, reconecte no Meu Pluggy',
};
const BROKEN_STATUS_PREFIX = 'REFRESH_FAILED';
const REFRESH_FAILED_MESSAGE = 'não consegui atualizar essa conexão hoje';

const itemStatusMessage = (status: string): string | null =>
  status.startsWith(BROKEN_STATUS_PREFIX)
    ? REFRESH_FAILED_MESSAGE
    : Object.hasOwn(ITEM_STATUS_MESSAGES, status)
      ? ITEM_STATUS_MESSAGES[status]
      : null;

const shortDate = (isoDate: string): string => {
  const [, month, day] = isoDate.split('-');
  return `${day}/${month}`;
};

const place = (expense: DigestExpenseLike): string =>
  expense.subtype ? `${expense.type} › ${expense.subtype}` : expense.type;

function syncWarnings(sync: SyncLike | null | undefined): string[] {
  if (!sync) return [];

  const itemWarnings: string[] = [];
  const brokenItemIds = new Set<string>();
  for (const item of sync.items ?? []) {
    const message = itemStatusMessage(item.status ?? '');
    if (!message) continue;
    if (item.itemId) brokenItemIds.add(item.itemId);
    itemWarnings.push(`⚠️ ${item.label ?? 'Uma conexão'}: ${message}`);
  }

  // The account error is an API message (often an HTTP body): it goes to the
  // logs, not to the chat. The chat only needs to know which account is stale —
  // and not even that when its connection is already flagged above: a broken
  // login fails every account under it, and the connection line says what to do.
  const accountWarnings: string[] = [];
  for (const account of sync.accounts ?? []) {
    if (!account.error) continue;
    if (account.itemId && brokenItemIds.has(account.itemId)) continue;
    accountWarnings.push(`⚠️ ${account.name ?? 'Uma conta'}: não consegui atualizar hoje`);
  }
  return [...itemWarnings, ...accountWarnings];
}

export function formatDigest(input: DigestMessageInput): string {
  const { digest, sync, locked } = input;
  const maxExpenses = input.maxExpenses ?? DEFAULT_MAX_EXPENSES;
  const maxIncomes = input.maxIncomes ?? DEFAULT_MAX_INCOMES;

  const lines: string[] = [`☀️ Resumo de ${shortDate(input.today)}`];
  // Sync trouble is one plain line: the raw error already went to stderr (the
  // cron log), and a status code means nothing in the chat.
  if (input.syncError) {
    lines.push('⚠️ Não consegui buscar as novidades dos bancos hoje, o resumo pode estar incompleto.');
  } else if (locked) {
    lines.push('⏳ A busca nos bancos ainda estava rodando, o resumo pode estar incompleto.');
  }
  lines.push('');

  const expenseCount = digest.counts?.expenses ?? digest.expenses.length;
  const incomeCount = digest.counts?.incomes ?? digest.incomes.length;

  if (digest.expenses.length === 0 && digest.incomes.length === 0) {
    lines.push('Nenhum gasto nem receita nova.');
  } else {
    if (expenseCount > 0) {
      lines.push(`Novos gastos (${expenseCount}) — ${formatBRL(digest.totals.expenses)}`);
      for (const expense of digest.expenses.slice(0, maxExpenses)) {
        lines.push(
          `• ${shortDate(expense.date)} ${expense.name} — ${formatBRL(expense.value)} · ${place(expense)}`
        );
      }
      const hidden = expenseCount - Math.min(digest.expenses.length, maxExpenses);
      if (hidden > 0) lines.push(`…e mais ${hidden} gasto${hidden > 1 ? 's' : ''}`);
    }

    if (incomeCount > 0) {
      if (expenseCount > 0) lines.push('');
      lines.push(`Novas receitas (${incomeCount}) — ${formatBRL(digest.totals.incomes)}`);
      for (const income of digest.incomes.slice(0, maxIncomes)) {
        lines.push(`• ${shortDate(income.date)} ${income.name} — ${formatBRL(income.value)}`);
      }
      const hidden = incomeCount - Math.min(digest.incomes.length, maxIncomes);
      if (hidden > 0) lines.push(`…e mais ${hidden} receita${hidden > 1 ? 's' : ''}`);
    }
  }

  const warnings = syncWarnings(sync);
  if (warnings.length > 0) {
    lines.push('');
    lines.push(...warnings);
  }

  if (digest.pending.count > 0) {
    lines.push('');
    lines.push(
      `⏳ ${digest.pending.count} esperando sua revisão no app — ${formatBRL(digest.pending.total)}`
    );
  }

  if (digest.anomalies > 0) {
    const many = digest.anomalies > 1;
    lines.push(
      `🚨 ${digest.anomalies} ${many ? 'lançamentos estranhos' : 'lançamento estranho'} para conferir no app`
    );
  }

  if (typeof input.monthToDate === 'number') {
    lines.push('');
    lines.push(`💰 Gastos do mês até agora: ${formatBRL(input.monthToDate)}`);
  }

  return lines.join('\n');
}
