import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDigest, type DigestLike } from '../scripts/lib/reportFormat';

const digest = (over: Partial<DigestLike> = {}): DigestLike => ({
  expenses: [],
  incomes: [],
  totals: { expenses: 0, incomes: 0 },
  pending: { count: 0, total: 0 },
  anomalies: 0,
  ...over,
});

const brl = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
    .format(value)
    .replace(/\u202f/g, '\u00a0');

test('renders the day with expenses, incomes and a month total', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest({
      expenses: [
        { name: 'iFood', value: 58.9, date: '2026-11-07', type: 'comida', subtype: 'Delivery' },
        { name: 'Uber', value: 21.5, date: '2026-11-08', type: 'transporte', subtype: null },
      ],
      incomes: [{ name: 'TED RECEBIDA', value: 3.07, date: '2026-11-06' }],
      totals: { expenses: 80.4, incomes: 3.07 },
    }),
    monthToDate: 9870,
  });

  const lines = message.split('\n');
  assert.equal(lines[0], '☀️ Resumo de 08/11');
  assert.equal(lines[2], `Novos gastos (2) — ${brl(80.4)}`);
  assert.equal(lines[3], `• 07/11 iFood — ${brl(58.9)} · comida › Delivery`);
  // No subtype: the glyph would dangle.
  assert.equal(lines[4], `• 08/11 Uber — ${brl(21.5)} · transporte`);
  assert.ok(message.includes(`Novas receitas (1) — ${brl(3.07)}`));
  assert.ok(message.includes(`💰 Gastos do mês até agora: ${brl(9870)}`));
});

test('says so when the day brought nothing, and stays quiet about healthy syncs', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest(),
    sync: {
      accounts: [{ accountId: 'acc-1', name: 'Nubank' }],
      items: [{ itemId: 'item-1', label: 'Nubank', status: 'UPDATED' }],
    },
  });

  assert.equal(message, '☀️ Resumo de 08/11\n\nNenhum gasto nem receita nova.');
});

test('caps the expense list and counts the rest', () => {
  const expenses = Array.from({ length: 20 }, (_, index) => ({
    name: `gasto ${index}`,
    value: 10,
    date: '2026-11-07',
    type: 'mercado',
  }));

  const message = formatDigest({
    today: '2026-11-08',
    digest: digest({ expenses, totals: { expenses: 200, incomes: 0 } }),
  });

  assert.equal(message.split('\n').filter(line => line.startsWith('• ')).length, 15);
  assert.ok(message.includes('…e mais 5 gastos'));
});

test('surfaces a failing account, a broken connection and anomalies', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest({ anomalies: 2, pending: { count: 12, total: 1204.1 } }),
    sync: {
      accounts: [{ accountId: 'acc-1', itemId: 'item-2', name: 'Nubank', error: 'LOGIN_ERROR' }],
      items: [{ itemId: 'item-1', label: 'Pedro', status: 'LOGIN_ERROR' }],
    },
  });

  assert.ok(message.includes('⚠️ Nubank: não consegui atualizar hoje'));
  assert.ok(message.includes('⚠️ Pedro: o acesso ao banco expirou, reconecte no Meu Pluggy'));
  assert.ok(message.includes(`⏳ 12 esperando sua revisão no app — ${brl(1204.1)}`));
  assert.ok(message.includes('🚨 2 lançamentos estranhos para conferir no app'));
  // The raw Pluggy code never reaches the chat.
  assert.ok(!message.includes('LOGIN_ERROR'));
});

test('the header uses the full count even when the list is capped', () => {
  const expenses = Array.from({ length: 20 }, (_, index) => ({
    name: `gasto ${index}`,
    value: 10,
    date: '2026-11-07',
    type: 'mercado',
  }));

  const message = formatDigest({
    today: '2026-11-08',
    digest: digest({
      counts: { expenses: 250, incomes: 0 },
      expenses,
      totals: { expenses: 2500, incomes: 0 },
    }),
  });

  assert.ok(message.includes(`Novos gastos (250) — ${brl(2500)}`));
  assert.ok(message.includes('…e mais 235 gastos'));
});

test('a locked sync is reported as such, not as a failure', () => {
  const message = formatDigest({ today: '2026-11-08', digest: digest(), locked: true });

  assert.deepEqual(message.split('\n').slice(0, 2), [
    '☀️ Resumo de 08/11',
    '⏳ A busca nos bancos ainda estava rodando, o resumo pode estar incompleto.',
  ]);
});

test('a report-only run (no sync body) reads like any other day', () => {
  const message = formatDigest({ today: '2026-11-08', digest: digest(), sync: null });

  assert.equal(message, '☀️ Resumo de 08/11\n\nNenhum gasto nem receita nova.');
});

test('a broken connection is reported once, not again for each of its accounts', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest(),
    sync: {
      accounts: [
        { accountId: 'acc-1', itemId: 'item-1', name: 'Nubank', error: '403: Forbidden' },
        { accountId: 'acc-2', itemId: 'item-1', name: 'Caixa', error: '403: Forbidden' },
        { accountId: 'acc-3', itemId: 'item-2', name: 'Inter', error: '500: boom' },
      ],
      items: [
        { itemId: 'item-1', label: 'Pedro', status: 'LOGIN_ERROR' },
        { itemId: 'item-2', label: 'Jéssica', status: 'UPDATED' },
      ],
    },
  });

  const warnings = message.split('\n').filter(line => line.startsWith('⚠️'));
  assert.deepEqual(warnings, [
    '⚠️ Pedro: o acesso ao banco expirou, reconecte no Meu Pluggy',
    // Its connection is healthy, so the account failure is news on its own.
    '⚠️ Inter: não consegui atualizar hoje',
  ]);
});

test('a status without a plain-language message is never alerted, prototype keys included', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest(),
    sync: {
      items: [
        { itemId: 'item-1', label: 'Pedro', status: 'UPDATING' },
        { itemId: 'item-2', label: 'Jéssica', status: 'toString' },
      ],
    },
  });

  assert.ok(!message.includes('⚠️'));
});

test('WAITING_USER_ACTION is a broken connection, the transient MFA prompt is not', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest(),
    sync: {
      items: [
        { itemId: 'item-1', label: 'Caixa', status: 'WAITING_USER_ACTION' },
        { itemId: 'item-2', label: 'Nubank', status: 'WAITING_USER_INPUT' },
        { itemId: 'item-3', label: 'Inter', status: 'OUTDATED' },
      ],
    },
  });

  assert.ok(message.includes('⚠️ Caixa: precisa de uma ação sua no Meu Pluggy'));
  assert.ok(message.includes('⚠️ Inter: a conexão parou de atualizar, reconecte no Meu Pluggy'));
  assert.ok(!message.includes('Nubank'));
});

test('a failed sync is reported in the header and the digest still goes out', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest({
      expenses: [{ name: 'Uber', value: 21.5, date: '2026-11-08', type: 'transporte' }],
      totals: { expenses: 21.5, incomes: 0 },
    }),
    syncError: '502: Bad Gateway',
    locked: false,
  });

  assert.deepEqual(message.split('\n').slice(0, 2), [
    '☀️ Resumo de 08/11',
    '⚠️ Não consegui buscar as novidades dos bancos hoje, o resumo pode estar incompleto.',
  ]);
  assert.ok(!message.includes('502'));
  assert.ok(message.includes(`Novos gastos (1) — ${brl(21.5)}`));
});

test('a sync error carrying an HTML error page never leaks into the chat', () => {
  const html = `502: <!DOCTYPE html>\n<html lang="en-US">${'<div>x</div>'.repeat(50)}</html>`;
  const message = formatDigest({ today: '2026-11-08', digest: digest(), syncError: html });

  assert.ok(!message.includes('html'));
  assert.ok(!message.includes('502'));
});

test('a failed refresh is a plain sentence, not the Pluggy code', () => {
  const message = formatDigest({
    today: '2026-11-08',
    digest: digest(),
    sync: { items: [{ itemId: 'item-1', label: 'Elo Caixa', status: 'REFRESH_FAILED_TIMEOUT' }] },
  });

  assert.ok(message.includes('⚠️ Elo Caixa: não consegui atualizar essa conexão hoje'));
  assert.ok(!message.includes('REFRESH_FAILED'));
});

test('one anomaly reads in the singular', () => {
  const message = formatDigest({ today: '2026-11-08', digest: digest({ anomalies: 1 }) });

  assert.ok(message.includes('🚨 1 lançamento estranho para conferir no app'));
});
