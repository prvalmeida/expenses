import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mapPluggyTransaction,
  accountAmount,
  derivePaymentType,
  deriveDirection,
  deriveInstallments,
  anchorPurchaseDate,
  resolveInstallmentPlan,
  installmentSeriesKeys,
  ownInstallmentProbe,
  impliedSeriesAnchor,
  probedSeriesKeys,
  seriesOccurrence,
  seriesClaimants,
  seriesClaimantFilter,
  SKIPPABLE_SERIES_FILTER,
  storedSeriesVerdict,
  shouldIgnore,
  PLUGGY_IGNORE_RULES,
  computeSyncWindow,
  suggestionBatch,
  validSuggestionAnswers,
} from '../lib/utils/pluggyUtils';

// --- mapPluggyTransaction: the raw-field reads ---------------------------

test('mapPluggyTransaction: narrows the timestamp and drops empty merchant names', () => {
  const base = {
    id: 'tx-1',
    accountId: 'acc-1',
    description: '  PANVEL   MATRIZ ',
    amount: 34.52,
  };

  // Pluggy sends a full ISO timestamp; everything downstream compares
  // PluggyTransaction.date as a YYYY-MM-DD string.
  const narrowed = mapPluggyTransaction({ ...base, date: '2026-08-14T03:00:00.000Z' });
  assert.equal(narrowed.date, '2026-08-14');
  assert.equal(narrowed.description, 'PANVEL MATRIZ');
  assert.equal(narrowed.descriptionRaw, '  PANVEL   MATRIZ ');

  // A bare date passes through untouched.
  assert.equal(mapPluggyTransaction({ ...base, date: '2026-08-14' }).date, '2026-08-14');

  // Both merchant name fields come back empty on some live rows.
  const withName = mapPluggyTransaction({
    ...base,
    date: '2026-08-14T03:00:00.000Z',
    merchant: { cnpj: '', name: 'panvel', businessName: '' },
  });
  assert.equal(withName.merchantName, 'panvel');

  const businessOnly = mapPluggyTransaction({
    ...base,
    date: '2026-08-14T03:00:00.000Z',
    merchant: { name: '', businessName: 'PAYPAL DO BRASIL' },
  });
  assert.equal(businessOnly.merchantName, 'PAYPAL DO BRASIL');

  const noMerchant = mapPluggyTransaction({ ...base, date: '2026-08-14T03:00:00.000Z', merchant: null });
  assert.equal(noMerchant.merchantName, undefined);
});

test('mapPluggyTransaction: stages a foreign purchase at its BRL value', () => {
  // The live Visa Caixa row (OPENCODE, 2026-09-29): US$ 10 charged as R$ 54,20.
  const usd = mapPluggyTransaction({
    id: 'tx-usd',
    accountId: 'acc-1',
    date: '2026-09-29T08:13:45.000Z',
    description: 'OPENCODE',
    currencyCode: 'USD',
    amount: 10,
    amountInAccountCurrency: 54.2,
  });
  assert.equal(usd.amount, 54.2);
  assert.equal(usd.currencyCode, 'BRL');
  assert.equal(usd.originalAmount, 10);
  assert.equal(usd.originalCurrencyCode, 'USD');

  // A BRL row is untouched and carries no original-* fields, even if Pluggy
  // echoes amountInAccountCurrency on it.
  const brl = mapPluggyTransaction({
    id: 'tx-brl',
    accountId: 'acc-1',
    date: '2026-09-29',
    description: 'PANVEL',
    currencyCode: 'BRL',
    amount: 34.52,
    amountInAccountCurrency: 34.52,
  });
  assert.equal(brl.amount, 34.52);
  assert.equal(brl.currencyCode, 'BRL');
  assert.equal(brl.originalAmount, undefined);
  assert.equal('originalCurrencyCode' in brl, false);
});

test('accountAmount: keeps the sign, refuses to guess without a conversion', () => {
  // A refund abroad: both values negative.
  assert.deepEqual(accountAmount({ amount: -10, currencyCode: 'usd', amountInAccountCurrency: -54.2 }), {
    amount: -54.2,
    currencyCode: 'BRL',
    originalAmount: -10,
    originalCurrencyCode: 'USD',
  });
  // Missing currency means BRL.
  assert.deepEqual(accountAmount({ amount: 5 }), { amount: 5, currencyCode: 'BRL' });
  // No conversion: the foreign code is kept so deriveStaging flags an anomaly
  // instead of importing dollars as reais.
  assert.deepEqual(accountAmount({ amount: 10, currencyCode: 'USD', amountInAccountCurrency: null }), {
    amount: 10,
    currencyCode: 'USD',
  });
});

// --- step 8: derivePaymentType, the ladder -------------------------------

test('derivePaymentType: the ladder, first match wins', () => {
  const cases: Array<{
    name: string;
    tx: Parameters<typeof derivePaymentType>[0];
    account: Parameters<typeof derivePaymentType>[1];
    expected: ReturnType<typeof derivePaymentType>;
  }> = [
    {
      name: 'CREDIT account always wins, regardless of paymentMethod',
      tx: { paymentData: { paymentMethod: 'PIX' } },
      account: { kind: 'CREDIT', cardBrand: 'Master Santander' },
      expected: { paymentType: 'credit', cardBrand: 'Master Santander' },
    },
    {
      name: 'CREDIT account with no cardBrand yet configured',
      tx: {},
      account: { kind: 'CREDIT' },
      expected: { paymentType: 'credit', cardBrand: undefined },
    },
    {
      name: 'PIX on a BANK account',
      tx: { paymentData: { paymentMethod: 'PIX' } },
      account: { kind: 'BANK' },
      expected: { paymentType: 'pix' },
    },
    {
      name: 'TED maps to debit — the app has no transfer type',
      tx: { paymentData: { paymentMethod: 'TED' } },
      account: { kind: 'BANK' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'DOC maps to debit',
      tx: { paymentData: { paymentMethod: 'DOC' } },
      account: { kind: 'BANK' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'TRANSFER maps to debit',
      tx: { paymentData: { paymentMethod: 'TRANSFER' } },
      account: { kind: 'BANK' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'BOLETO maps to debit',
      tx: { paymentData: { paymentMethod: 'BOLETO' } },
      account: { kind: 'BANK' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'unknown paymentMethod falls back to the account default',
      tx: { paymentData: { paymentMethod: 'SOMETHING_ELSE' } },
      account: { kind: 'BANK', defaultPaymentType: 'debit' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'no paymentMethod at all falls back to the account default',
      tx: {},
      account: { kind: 'BANK', defaultPaymentType: 'debit' },
      expected: { paymentType: 'debit' },
    },
    {
      name: 'no paymentMethod and no account default falls back to debit',
      tx: {},
      account: { kind: 'BANK' },
      expected: { paymentType: 'debit' },
    },
  ];

  for (const { name, tx, account, expected } of cases) {
    assert.deepEqual(derivePaymentType(tx, account), expected, name);
  }
});

// --- step 8: deriveDirection, the direction cross-check -------------------

test('deriveDirection: tx.type is primary, amount sign is a kind-aware cross-check', () => {
  const cases: Array<{
    name: string;
    tx: Parameters<typeof deriveDirection>[0];
    account: Parameters<typeof deriveDirection>[1];
    expectAnomaly: boolean;
    expectedDirection?: 'outflow' | 'inflow';
  }> = [
    // BANK: the amount is the effect on the balance, so an outflow is negative.
    { name: 'BANK DEBIT + negative agree: outflow', tx: { type: 'DEBIT', amount: -516.91 }, account: { kind: 'BANK' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'BANK CREDIT + positive agree: inflow', tx: { type: 'CREDIT', amount: 6400 }, account: { kind: 'BANK' }, expectAnomaly: false, expectedDirection: 'inflow' },
    { name: 'BANK DEBIT + positive disagree: anomaly', tx: { type: 'DEBIT', amount: 42 }, account: { kind: 'BANK' }, expectAnomaly: true },
    { name: 'BANK CREDIT + negative disagree: anomaly', tx: { type: 'CREDIT', amount: -42 }, account: { kind: 'BANK' }, expectAnomaly: true },

    // CREDIT: the amount is the size of the charge against the bill, so a
    // purchase is POSITIVE. These four are the live Caixa shapes — reading
    // them with BANK's convention made every card purchase an anomaly.
    { name: 'CREDIT DEBIT + positive agree: outflow (NETFLIX 44.9)', tx: { type: 'DEBIT', amount: 44.9 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'CREDIT CREDIT + negative agree: inflow (AJUSTE CRED -0.05)', tx: { type: 'CREDIT', amount: -0.05 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'inflow' },
    { name: 'CREDIT DEBIT + negative disagree: anomaly', tx: { type: 'DEBIT', amount: -44.9 }, account: { kind: 'CREDIT' }, expectAnomaly: true },
    { name: 'CREDIT CREDIT + positive disagree: anomaly', tx: { type: 'CREDIT', amount: 0.05 }, account: { kind: 'CREDIT' }, expectAnomaly: true },

    // No tx.type: the sign alone decides, still per the account's convention.
    { name: 'BANK no type: negative -> outflow', tx: { type: undefined, amount: -1 }, account: { kind: 'BANK' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'BANK no type: positive -> inflow', tx: { type: undefined, amount: 1 }, account: { kind: 'BANK' }, expectAnomaly: false, expectedDirection: 'inflow' },
    { name: 'CREDIT no type: positive -> outflow', tx: { type: undefined, amount: 1 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'CREDIT no type: negative -> inflow', tx: { type: undefined, amount: -1 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'inflow' },
    // A zero amount carries no sign, so it cross-checks nothing: a fully
    // annulled estorno (CREDIT 0 on a card, which Caixa emits) must resolve
    // from tx.type rather than reading "not positive" as a negative and
    // disagreeing with it.
    { name: 'CREDIT CREDIT + zero: tx.type decides, no anomaly', tx: { type: 'CREDIT', amount: 0 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'inflow' },
    { name: 'CREDIT DEBIT + zero: tx.type decides, no anomaly', tx: { type: 'DEBIT', amount: 0 }, account: { kind: 'CREDIT' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'BANK DEBIT + zero: tx.type decides, no anomaly', tx: { type: 'DEBIT', amount: 0 }, account: { kind: 'BANK' }, expectAnomaly: false, expectedDirection: 'outflow' },
    { name: 'zero amount and no tx.type: nothing resolves it, anomaly', tx: { type: undefined, amount: 0 }, account: { kind: 'BANK' }, expectAnomaly: true },
  ];

  for (const { name, tx, account, expectAnomaly, expectedDirection } of cases) {
    const result = deriveDirection(tx, account);
    if (expectAnomaly) {
      assert.equal(result.direction, undefined, name);
      assert.ok(result.anomalyReason, `${name}: expected an anomalyReason`);
      // The reason must name the account kind: with the convention now
      // depending on it, "the sign disagrees" is not diagnosable on its own.
      assert.match(result.anomalyReason!, new RegExp(account.kind), name);
    } else {
      assert.equal(result.direction, expectedDirection, name);
      assert.equal(result.anomalyReason, undefined, name);
    }
  }
});

// --- step 9: deriveInstallments, the plausibility guard --------------------

test('deriveInstallments: plausibility guard and the MAX_INSTALLMENTS bound', () => {
  const cases: Array<{
    name: string;
    fields: Parameters<typeof deriveInstallments>[0];
    expected: ReturnType<typeof deriveInstallments>;
  }> = [
    { name: 'missing current: undefined', fields: { installmentTotal: 6 }, expected: undefined },
    { name: 'missing total: undefined', fields: { installmentCurrent: 3 }, expected: undefined },
    { name: 'a plausible mid-series installment', fields: { installmentCurrent: 3, installmentTotal: 6 }, expected: { current: 3, total: 6 } },
    { name: 'total of 1 is not an installment plan', fields: { installmentCurrent: 1, installmentTotal: 1 }, expected: undefined },
    { name: 'current below 1 is implausible', fields: { installmentCurrent: 0, installmentTotal: 6 }, expected: undefined },
    { name: 'current above total is implausible', fields: { installmentCurrent: 7, installmentTotal: 6 }, expected: undefined },
    { name: 'total at the MAX_INSTALLMENTS bound is accepted', fields: { installmentCurrent: 1, installmentTotal: 72 }, expected: { current: 1, total: 72 } },
    { name: 'total over the MAX_INSTALLMENTS bound is rejected', fields: { installmentCurrent: 1, installmentTotal: 73 }, expected: undefined },
    { name: 'a wildly unbounded total is rejected, not just clamped', fields: { installmentCurrent: 1, installmentTotal: 999999 }, expected: undefined },
  ];

  for (const { name, fields, expected } of cases) {
    assert.deepEqual(deriveInstallments(fields), expected, name);
  }
});

// --- step 11: anchorPurchaseDate, the anchor-date back-off ----------------

test('anchorPurchaseDate: a mid-series row backs off to the purchase month', () => {
  const cases: Array<{
    name: string;
    row: { date: string; purchaseDate?: string | null };
    installments?: { current: number };
    expected: string;
  }> = [
    {
      name: 'no installments: the row date is already the purchase date',
      row: { date: '2026-06-04' },
      installments: undefined,
      expected: '2026-06-04',
    },
    {
      name: 'installment 1 of N: no back-off needed',
      row: { date: '2026-06-04' },
      installments: { current: 1 },
      expected: '2026-06-04',
    },
    {
      name: '3 of 6, posted in June, purchased in April',
      row: { date: '2026-06-04' },
      installments: { current: 3 },
      expected: '2026-04-04',
    },
    {
      name: 'boundary: a January posting backs into the previous December',
      row: { date: '2026-01-10' },
      installments: { current: 2 },
      expected: '2025-12-10',
    },
    {
      name: 'boundary: a day-31 posting backs off across a 3-month gap, spanning a shorter month',
      row: { date: '2026-05-31' },
      // Backing off 3 months from May 31 lands on Feb (28 days in 2026), so the
      // reconstruction clamps to the last valid day of that month rather than
      // overflowing into March.
      installments: { current: 4 },
      expected: '2026-02-28',
    },
    {
      name: 'boundary: a day-31 posting backing off one month clamps to April 30',
      row: { date: '2026-05-31' },
      installments: { current: 2 },
      expected: '2026-04-30',
    },
    // Pluggy's own purchaseDate wins over the month arithmetic whenever it is
    // present — the live 4/4 row the fallback would have put three weeks and a
    // month late.
    {
      name: 'reported purchaseDate wins over the back-off',
      row: { date: '2026-08-14', purchaseDate: '2026-04-23' },
      installments: { current: 4 },
      expected: '2026-04-23',
    },
    {
      name: 'reported purchaseDate is used on a single-charge row too',
      row: { date: '2026-08-14', purchaseDate: '2026-08-12' },
      installments: undefined,
      expected: '2026-08-12',
    },
    {
      name: 'a purchaseDate equal to the posting date is fine',
      row: { date: '2026-08-14', purchaseDate: '2026-08-14' },
      installments: undefined,
      expected: '2026-08-14',
    },
    // A charge cannot post before it happens, so a later value is bad upstream
    // data: fall back rather than file the expense in a future month.
    {
      name: 'a purchaseDate after the posting date is rejected, back-off applies',
      row: { date: '2026-06-04', purchaseDate: '2026-09-01' },
      installments: { current: 3 },
      expected: '2026-04-04',
    },
    {
      name: 'a purchaseDate after the posting date on a single charge falls back to the row date',
      row: { date: '2026-06-04', purchaseDate: '2026-09-01' },
      installments: undefined,
      expected: '2026-06-04',
    },
    {
      name: 'null/blank purchaseDate is ignored',
      row: { date: '2026-06-04', purchaseDate: null },
      installments: { current: 3 },
      expected: '2026-04-04',
    },
  ];

  for (const { name, row, installments, expected } of cases) {
    assert.equal(anchorPurchaseDate(row, installments), expected, name);
  }
});

// --- step 10: shouldIgnore, the double-counting guard ----------------------

const baseTx = {
  id: 'tx-1',
  accountId: 'acc-1',
  date: '2026-06-01',
  description: 'COMPRA QUALQUER',
  amount: -50,
};

test('shouldIgnore: credit-inflow — an inflow on a CREDIT account is never income', () => {
  const outcome = shouldIgnore(
    baseTx,
    { kind: 'CREDIT' },
    'inflow',
    { linkedAccountIds: new Set() }
  );
  assert.equal(outcome.ignored, true);
  assert.equal(outcome.ruleId, 'credit-inflow');
});

test('shouldIgnore: credit-inflow does not fire on a CREDIT outflow (an ordinary purchase)', () => {
  const outcome = shouldIgnore(
    baseTx,
    { kind: 'CREDIT' },
    'outflow',
    { linkedAccountIds: new Set() }
  );
  assert.equal(outcome.ignored, false);
});

test('shouldIgnore: card-bill-payment — an outflow on a BANK account paying a card bill', () => {
  const descriptions = ['PAGAMENTO FATURA CARTAO', 'PAGTO CARTAO VISA', 'PAGAMENTO DE CARTAO', 'PAGAMENTO CARTAO XPTO'];
  for (const description of descriptions) {
    const outcome = shouldIgnore(
      { ...baseTx, description },
      { kind: 'BANK' },
      'outflow',
      { linkedAccountIds: new Set() }
    );
    assert.equal(outcome.ignored, true, description);
    assert.equal(outcome.ruleId, 'card-bill-payment', description);
  }
});

test('shouldIgnore: card-bill-payment does not fire on an ordinary BANK outflow', () => {
  const outcome = shouldIgnore(
    { ...baseTx, description: 'SUPERMERCADO BOM PRECO' },
    { kind: 'BANK' },
    'outflow',
    { linkedAccountIds: new Set() }
  );
  assert.equal(outcome.ignored, false);
});

test('shouldIgnore: card-bill-payment does not fire on an inflow (only checks outflows)', () => {
  const outcome = shouldIgnore(
    { ...baseTx, description: 'PAGAMENTO FATURA CARTAO' },
    { kind: 'BANK' },
    'inflow',
    { linkedAccountIds: new Set() }
  );
  assert.equal(outcome.ignored, false);
});

test('shouldIgnore: own-transfer — only the counterparty side is checked, never the holder\'s own side', () => {
  const cases: Array<{
    name: string;
    ownDocuments?: string;
    tx: Parameters<typeof shouldIgnore>[0];
    direction: Parameters<typeof shouldIgnore>[2];
    linkedAccountIds: Set<string>;
    expectedIgnored: boolean;
  }> = [
    {
      name: 'outflow whose counterparty (receiver) document is in PLUGGY_OWN_DOCUMENTS: ignored',
      ownDocuments: '11122233344,55566677788',
      tx: { ...baseTx, paymentData: { receiver: { documentNumber: '11122233344' } } },
      direction: 'outflow',
      linkedAccountIds: new Set(),
      expectedIgnored: true,
    },
    {
      name: 'inflow whose payer document is in PLUGGY_OWN_DOCUMENTS: NOT ignored (document check is outflow-only)',
      ownDocuments: '11122233344,55566677788',
      tx: { ...baseTx, paymentData: { payer: { documentNumber: '11122233344' } } },
      direction: 'inflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'salary shape: inflow whose RECEIVER (the holder) is in PLUGGY_OWN_DOCUMENTS but whose payer is not — must NOT be ignored',
      ownDocuments: '99988877766',
      tx: { ...baseTx, paymentData: { receiver: { documentNumber: '99988877766' }, payer: { documentNumber: '00000000000' } } },
      direction: 'inflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'ordinary purchase shape: outflow whose PAYER (the holder) is in PLUGGY_OWN_DOCUMENTS but whose receiver is not — must NOT be ignored',
      ownDocuments: '11122233344',
      tx: { ...baseTx, paymentData: { payer: { documentNumber: '11122233344' }, receiver: { documentNumber: '00000000000' } } },
      direction: 'outflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'live payload shape: receiver documentNumber as { type, value } with punctuation, env as bare digits: ignored',
      ownDocuments: '00684932075',
      tx: { ...baseTx, paymentData: { receiver: { documentNumber: { type: 'CPF', value: '006.849.320-75' } } } },
      direction: 'outflow',
      linkedAccountIds: new Set(),
      expectedIgnored: true,
    },
    {
      name: 'live salary-portability shape: TED inflow whose payer is the holder\'s own CPF — must NOT be ignored',
      ownDocuments: '00684932075',
      tx: {
        ...baseTx,
        description: 'RECEBIMENTO TED SALARIO',
        paymentData: { paymentMethod: 'TED', payer: { documentNumber: { type: 'CPF', value: '006.849.320-75' } } },
      },
      direction: 'inflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'env written with punctuation still matches',
      ownDocuments: ' 006.849.320-75 ',
      tx: { ...baseTx, paymentData: { receiver: { documentNumber: { type: 'CPF', value: '006.849.320-75' } } } },
      direction: 'outflow',
      linkedAccountIds: new Set(),
      expectedIgnored: true,
    },
    {
      name: 'live payload shape, a different CPF: NOT ignored',
      ownDocuments: '00684932075',
      tx: { ...baseTx, paymentData: { receiver: { documentNumber: { type: 'CPF', value: '030.397.110-08' } } } },
      direction: 'outflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'live salary shape: holder as { type, value } RECEIVER of an inflow — must NOT be ignored',
      ownDocuments: '00684932075',
      tx: {
        ...baseTx,
        paymentData: {
          receiver: { documentNumber: { type: 'CPF', value: '006.849.320-75' } },
          payer: { documentNumber: { type: 'CNPJ', value: '15.458.345/0001-60' } },
        },
      },
      direction: 'inflow',
      linkedAccountIds: new Set(),
      expectedIgnored: false,
    },
    {
      name: 'outflow whose counterparty (receiver) accountId is another linked PluggyAccount: ignored',
      tx: { ...baseTx, paymentData: { receiver: { accountId: 'acc-2' } } },
      direction: 'outflow',
      linkedAccountIds: new Set(['acc-1', 'acc-2']),
      expectedIgnored: true,
    },
    {
      name: 'inflow whose counterparty (payer) accountId is another linked PluggyAccount: ignored',
      tx: { ...baseTx, paymentData: { payer: { accountId: 'acc-2' } } },
      direction: 'inflow',
      linkedAccountIds: new Set(['acc-1', 'acc-2']),
      expectedIgnored: true,
    },
    {
      name: 'salary shape via accountId: inflow whose RECEIVER (the holder) accountId is linked but whose payer is not — must NOT be ignored',
      tx: { ...baseTx, paymentData: { receiver: { accountId: 'acc-1' }, payer: { accountId: 'someone-elses-account' } } },
      direction: 'inflow',
      linkedAccountIds: new Set(['acc-1']),
      expectedIgnored: false,
    },
    {
      name: 'does not fire on an unrelated counterparty',
      tx: { ...baseTx, paymentData: { receiver: { accountId: 'someone-elses-account', documentNumber: '00000000000' } } },
      direction: 'outflow',
      linkedAccountIds: new Set(['acc-1']),
      expectedIgnored: false,
    },
  ];

  for (const { name, ownDocuments, tx, direction, linkedAccountIds, expectedIgnored } of cases) {
    const previous = process.env.PLUGGY_OWN_DOCUMENTS;
    if (ownDocuments === undefined) delete process.env.PLUGGY_OWN_DOCUMENTS;
    else process.env.PLUGGY_OWN_DOCUMENTS = ownDocuments;
    try {
      const outcome = shouldIgnore(tx, { kind: 'BANK' }, direction, { linkedAccountIds });
      assert.equal(outcome.ignored, expectedIgnored, name);
      if (expectedIgnored) assert.equal(outcome.ruleId, 'own-transfer', name);
    } finally {
      if (previous === undefined) delete process.env.PLUGGY_OWN_DOCUMENTS;
      else process.env.PLUGGY_OWN_DOCUMENTS = previous;
    }
  }
});

test('shouldIgnore: an ordinary pending row matches no ignore rule', () => {
  const outcome = shouldIgnore(
    baseTx,
    { kind: 'BANK' },
    'outflow',
    { linkedAccountIds: new Set(['acc-1']) }
  );
  assert.equal(outcome.ignored, false);
  assert.equal(outcome.ruleId, undefined);
});

test('PLUGGY_IGNORE_RULES: every rule carries a stable id and a human reason for statusReason', () => {
  for (const rule of PLUGGY_IGNORE_RULES) {
    assert.ok(rule.id.length > 0);
    assert.ok(rule.reason.length > 0);
  }
});

// --- resolveInstallmentPlan: how many expenses, dated when ----------------

test('resolveInstallmentPlan: purchaseDate anchors a series without a plausible current', () => {
  const cases: Array<{
    name: string;
    row: Parameters<typeof resolveInstallmentPlan>[0];
    expected: { date: string; installments: number; isGroup: boolean } | { reason: true };
  }> = [
    {
      name: 'no installment metadata: a single expense on the row date',
      row: { date: '2026-08-14' },
      expected: { date: '2026-08-14', installments: 1, isGroup: false },
    },
    {
      name: 'total of 1 is not a group',
      row: { date: '2026-08-14', installmentCurrent: 1, installmentTotal: 1 },
      expected: { date: '2026-08-14', installments: 1, isGroup: false },
    },
    {
      name: 'plausible current + total: the full series, anchored by back-off',
      row: { date: '2026-08-14', installmentCurrent: 3, installmentTotal: 6 },
      expected: { date: '2026-06-14', installments: 6, isGroup: true },
    },
    {
      name: 'reported purchaseDate wins over the back-off',
      row: { date: '2026-08-14', purchaseDate: '2026-04-23', installmentCurrent: 4, installmentTotal: 4 },
      expected: { date: '2026-04-23', installments: 4, isGroup: true },
    },
    // The fix: the anchor and the total fully determine the series, so a
    // missing/implausible installmentNumber is no longer a reason to park the
    // row — installmentCurrent only feeds the month-arithmetic fallback.
    {
      name: 'no current but a usable purchaseDate: still expandable',
      row: { date: '2026-08-14', purchaseDate: '2026-04-23', installmentTotal: 5 },
      expected: { date: '2026-04-23', installments: 5, isGroup: true },
    },
    {
      name: 'implausible current but a usable purchaseDate: still expandable',
      row: { date: '2026-08-14', purchaseDate: '2026-04-23', installmentCurrent: 9, installmentTotal: 5 },
      expected: { date: '2026-04-23', installments: 5, isGroup: true },
    },
    {
      name: 'no current and no purchaseDate: unanchorable, stays pending',
      row: { date: '2026-08-14', installmentTotal: 5 },
      expected: { reason: true },
    },
    {
      name: 'a purchaseDate after the posting date is not usable either',
      row: { date: '2026-08-14', purchaseDate: '2026-09-01', installmentTotal: 5 },
      expected: { reason: true },
    },
    {
      name: 'a total past MAX_INSTALLMENTS is rejected even with a purchaseDate',
      row: { date: '2026-08-14', purchaseDate: '2026-04-23', installmentCurrent: 1, installmentTotal: 500 },
      expected: { reason: true },
    },
  ];

  for (const { name, row, expected } of cases) {
    const result = resolveInstallmentPlan(row);
    if ('reason' in expected) {
      assert.ok('reason' in result, `${name}: expected a reason`);
    } else {
      assert.ok('plan' in result, `${name}: expected a plan`);
      assert.deepEqual((result as { plan: unknown }).plan, expected, name);
    }
  }
});

// --- computeSyncWindow: the fetch window --------------------------------

const NOW = new Date('2026-09-24T12:00:00.000Z');

test('computeSyncWindow: never synced (or reset) reads from the start date', () => {
  assert.deepEqual(computeSyncWindow({ connectedAt: '2026-09-16' }, 5, NOW), {
    from: '2026-09-16',
    to: '2026-09-24',
  });
  assert.deepEqual(computeSyncWindow({ connectedAt: '2026-09-16', lastSyncedAt: null }, 5, NOW), {
    from: '2026-09-16',
    to: '2026-09-24',
  });
});

test('computeSyncWindow: re-covers the overlap past lastSyncedAt', () => {
  const window = computeSyncWindow(
    { connectedAt: '2026-08-01', lastSyncedAt: new Date('2026-09-20T10:00:00.000Z') },
    5,
    NOW
  );
  assert.deepEqual(window, { from: '2026-09-15', to: '2026-09-24' });
});

test('computeSyncWindow: a start date later than the overlap wins', () => {
  // The user moved the start date forward past the overlap: nothing before it
  // is fetched, even though lastSyncedAt would reach further back.
  const window = computeSyncWindow(
    { connectedAt: '2026-09-18', lastSyncedAt: new Date('2026-09-20T10:00:00.000Z') },
    5,
    NOW
  );
  assert.deepEqual(window, { from: '2026-09-18', to: '2026-09-24' });
});

// --- the suggestion pass: pure helpers -----------------------------------

test('suggestionBatch: dedupes per direction, order-stable, drops empties', () => {
  const rows = [
    { direction: 'outflow' as const, description: 'NETFLIX.COM' },
    { direction: 'outflow' as const, description: 'PANVEL MATRIZ' },
    { direction: 'outflow' as const, description: 'NETFLIX.COM' },
    { direction: 'inflow' as const, description: 'CRED SALARIO' },
    { direction: 'inflow' as const, description: 'CRED SALARIO' },
    { direction: 'outflow' as const, description: '' },
    { direction: 'outflow' as const, description: '   ' },
    { direction: 'inflow' as const, description: 'NETFLIX.COM' },
  ];

  // The same merchant as an outflow and as a refund inflow is classified
  // against two different category lists, so neither occurrence may
  // suppress the other.
  assert.deepEqual(suggestionBatch(rows), {
    expenses: ['NETFLIX.COM', 'PANVEL MATRIZ'],
    incomes: ['CRED SALARIO', 'NETFLIX.COM'],
  });

  assert.deepEqual(suggestionBatch([]), { expenses: [], incomes: [] });
});

test('validSuggestionAnswers: only pairs that exist in the live category list survive', () => {
  const categories = [
    { name: 'comida', subtypes: ['Restaurante', 'Delivery'] },
    { name: 'saúde', subtypes: ['Farmácia', 'Remédios'] },
    { name: 'transporte', subtypes: ['Combustível'] },
    { name: 'salário', subtypes: [] },
  ];

  const answers = {
    'NETFLIX.COM': { type: 'lazer', subtype: 'Streaming' },        // dead type: dropped
    'PANVEL MATRIZ': { type: 'saúde', subtype: 'wrong-subtype' },   // valid type, alien subtype: degraded to type only
    'UBER TRIP': { type: 'transporte', subtype: 'Combustível' },   // fully valid
    'CRED SALARIO': { type: 'salário', subtype: 'qualquer' },      // income shape: subtype dropped
    'WEIRD': 'not-an-object',                                      // malformed: dropped
    'ALSO WEIRD': { subtype: 'Remédios' },                          // no type: dropped
  };

  assert.deepEqual(validSuggestionAnswers(answers, categories), {
    'PANVEL MATRIZ': { type: 'saúde' },
    'UBER TRIP': { type: 'transporte', subtype: 'Combustível' },
    'CRED SALARIO': { type: 'salário' },
  });

  assert.deepEqual(validSuggestionAnswers({}, categories), {});
});

// --- installmentSeriesKeys: the "series already stored?" probe ------------

test('installmentSeriesKeys: every installment of the series, from the same anchor as the import', () => {
  const keys = installmentSeriesKeys({
    amount: 120.5,
    date: '2026-09-10',
    purchaseDate: '2026-07-31',
    installmentCurrent: 3,
    installmentTotal: 3,
    paymentType: 'credit',
    cardBrand: 'Visa Caixa',
  });
  assert.deepEqual(keys, [
    { value: 120.5, date: '2026-07-31', cardBrand: 'Visa Caixa', installment: 1, totalInstallments: 3 },
    { value: 120.5, date: '2026-08-31', cardBrand: 'Visa Caixa', installment: 2, totalInstallments: 3 },
    { value: 120.5, date: '2026-09-30', cardBrand: 'Visa Caixa', installment: 3, totalInstallments: 3 },
  ]);
});

test('installmentSeriesKeys: a later installment row yields the same keys as the first', () => {
  const base = { amount: 50, installmentTotal: 4, paymentType: 'credit', cardBrand: 'Elo Caixa' };
  const first = installmentSeriesKeys({ ...base, date: '2026-05-12', purchaseDate: '2026-05-10', installmentCurrent: 1 });
  const third = installmentSeriesKeys({ ...base, date: '2026-07-12', purchaseDate: '2026-05-10', installmentCurrent: 3 });
  assert.deepEqual(third, first);
});

test('installmentSeriesKeys: undefined for anything that is not an expandable credit group', () => {
  const base = { amount: 50, date: '2026-05-12', installmentCurrent: 1, installmentTotal: 4, paymentType: 'credit', cardBrand: 'Elo Caixa' };
  assert.equal(installmentSeriesKeys({ ...base, installmentTotal: 1 }), undefined);
  assert.equal(installmentSeriesKeys({ ...base, paymentType: 'debit' }), undefined);
  assert.equal(installmentSeriesKeys({ ...base, cardBrand: null }), undefined);
  // No plausible current and no purchaseDate — the import parks it, so the probe must too.
  assert.equal(installmentSeriesKeys({ ...base, installmentCurrent: null }), undefined);
});

// --- ownInstallmentProbe: finding a series stored on its real dates -------

// A live Caixa row with no purchaseDate: 3/3 posted on the August statement.
// The month arithmetic anchors it on 2026-06-14; the series was stored from the
// receipt on 2026-05-16, 06-16 and 07-16, so the exact probe never matched it.
const unanchoredRow = {
  amount: 99.34,
  date: '2026-08-14',
  installmentCurrent: 3,
  installmentTotal: 3,
  paymentType: 'credit',
  cardBrand: 'Elo Caixa',
};

test('ownInstallmentProbe: the row position, dated inside the window before posting', () => {
  assert.deepEqual(ownInstallmentProbe(unanchoredRow), {
    value: 99.34,
    cardBrand: 'Elo Caixa',
    installment: 3,
    totalInstallments: 3,
    dateFrom: '2026-06-30',
    dateTo: '2026-08-14',
  });
});

test('probedSeriesKeys: each stored hit implies a whole series to check', () => {
  const probe = ownInstallmentProbe(unanchoredRow)!;
  const stored = '2026-07-16';
  assert.ok(stored >= probe.dateFrom && stored <= probe.dateTo);
  assert.equal(impliedSeriesAnchor(stored, probe.installment), '2026-05-16');

  const series = probedSeriesKeys(probe, [stored, stored, '2026-08-01']);
  // Two hits on one day are one candidate series (counted twice by storedCopies).
  assert.deepEqual(
    series.map(keys => keys.map(key => key.date)),
    [
      ['2026-05-16', '2026-06-16', '2026-07-16'],
      ['2026-06-01', '2026-07-01', '2026-08-01'],
    ]
  );
  assert.ok(series.flat().every(key => key.value === 99.34 && key.totalInstallments === 3));
  // The plan's own anchor sits on the reconstructed month — what the exact
  // probe used to look for.
  assert.equal(installmentSeriesKeys(unanchoredRow)?.[0].date, '2026-06-14');
});

test('ownInstallmentProbe: a row with a usable purchaseDate is anchored exactly, never probed', () => {
  // A window around a real purchase day only finds other, identical purchases.
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, purchaseDate: '2026-05-20' }), undefined);
  // A purchaseDate after the posting date is unusable, so the row is probed.
  assert.ok(ownInstallmentProbe({ ...unanchoredRow, purchaseDate: '2026-09-01' }));
});

test('ownInstallmentProbe: a row staged before migration 002 still holds a timestamp', () => {
  const probe = ownInstallmentProbe({ ...unanchoredRow, date: '2026-08-14T03:00:00.000Z' });
  assert.equal(probe?.dateFrom, '2026-06-30');
  assert.equal(probe?.dateTo, '2026-08-14');
});

test('ownInstallmentProbe: undefined without a plausible position or a card', () => {
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, installmentCurrent: null }), undefined);
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, installmentCurrent: 4 }), undefined);
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, installmentTotal: 1 }), undefined);
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, cardBrand: null }), undefined);
  assert.equal(ownInstallmentProbe({ ...unanchoredRow, paymentType: 'debit' }), undefined);
});

test('impliedSeriesAnchor: backs off by the installment position', () => {
  assert.equal(impliedSeriesAnchor('2026-07-16', 1), '2026-07-16');
  assert.equal(impliedSeriesAnchor('2027-01-25', 8), '2026-06-25');
});

// --- seriesOccurrence: telling identical purchases apart ------------------

test('seriesOccurrence: counts the resolved rows of the same series posted in the same month', () => {
  const base = { amount: 100, purchaseDate: '2026-05-10', installmentTotal: 3, paymentType: 'credit', cardBrand: 'Visa Caixa' };
  const a1 = { ...base, date: '2026-05-12', installmentCurrent: 1 };
  const b1 = { ...a1 };
  const a2 = { ...base, date: '2026-06-12', installmentCurrent: 2 };

  assert.equal(seriesOccurrence(a1, []), 1);
  // A second identical purchase posted the same month is the 2nd occurrence.
  assert.equal(seriesOccurrence(b1, [a1]), 2);
  // The same purchase's earlier installment is not another purchase.
  assert.equal(seriesOccurrence(a2, [a1, b1]), 1);
  // Another value is another series.
  assert.equal(seriesOccurrence(b1, [{ ...a1, amount: 99 }]), 1);
});

test('seriesOccurrence: rows without installmentCurrent are told apart by posting month', () => {
  const base = { amount: 50, purchaseDate: '2026-05-10', installmentTotal: 4, paymentType: 'credit', cardBrand: 'Elo Caixa' };
  const may = { ...base, date: '2026-05-15' };
  const june = { ...base, date: '2026-06-15' };
  assert.equal(seriesOccurrence(june, [may]), 1);
  assert.equal(seriesOccurrence(june, [may, { ...june }]), 2);
});

test('seriesOccurrence: 1 for a row that is not an installment group', () => {
  assert.equal(
    seriesOccurrence({ amount: 10, date: '2026-05-01', paymentType: 'pix' }, [{ amount: 10, date: '2026-05-01', paymentType: 'pix' }]),
    1
  );
});

// --- which rows the stored-series pass reads -----------------------------

test('SKIPPABLE_SERIES_FILTER: PENDING card rows are checked too', () => {
  // Live case (MERCADOLIVRE VAMPPETSH 5/10): the whole 10x series was stored,
  // but the row stayed PENDING on Pluggy and the POSTED-only pass never saw it,
  // so every month came back to Revisar.
  assert.equal('pluggyStatus' in SKIPPABLE_SERIES_FILTER, false);
  assert.equal(SKIPPABLE_SERIES_FILTER.status, 'pending');
  assert.equal(SKIPPABLE_SERIES_FILTER.paymentType, 'credit');
});

test('seriesClaimantFilter: claimants share the row pluggyStatus', () => {
  const row = { ...unanchoredRow, pluggyId: 'p-1', pluggyStatus: 'PENDING', amount: 64.66 };
  const filter = seriesClaimantFilter(row);
  // Two identical purchases on one statement are both PENDING: each must count
  // the other, or both take the single stored copy.
  assert.equal(filter.pluggyStatus, 'PENDING');
  assert.deepEqual(filter.pluggyId, { $ne: 'p-1' });
  assert.equal(filter.cardBrand, row.cardBrand);
  assert.equal(filter.installmentTotal, row.installmentTotal);
  assert.ok(filter.amount.$gte < 64.66 && filter.amount.$lte > 64.66);
  assert.ok(filter.amount.$gte > 64.64 && filter.amount.$lte < 64.68);
  // A POSTED row keeps ignoring PENDING rows: a re-post under a new id is the
  // same purchase, not a second one.
  assert.equal(seriesClaimantFilter({ ...row, pluggyStatus: 'POSTED' }).pluggyStatus, 'POSTED');
});

// --- seriesClaimants + storedSeriesVerdict: is the series stored? ---------

const claimant = (row: object, status: string) => ({ ...unanchoredRow, ...row, status });

test('seriesClaimants: a row with a purchaseDate counts the resolved rows seriesOccurrence counts', () => {
  const row = { ...unanchoredRow, purchaseDate: '2026-05-20', date: '2026-07-14', installmentCurrent: 3 };
  // Another purchase on another day (reviewer scenario: A on 05-10 stored, B on
  // 05-20 not): a different exact series, so no claim — and B is not probed,
  // so A's copy is never counted for it.
  const a = claimant({ purchaseDate: '2026-05-10', date: '2026-07-14' }, 'imported');
  assert.deepEqual(seriesClaimants(row, [a]), { resolved: 0, pending: 0 });
  // An identical purchase posted the same month and already resolved.
  assert.deepEqual(seriesClaimants(row, [claimant({ ...row }, 'imported')]), { resolved: 1, pending: 0 });
  // Pending rows never count against an exact row (pre-existing rule).
  assert.deepEqual(seriesClaimants(row, [claimant({ ...row }, 'pending')]), { resolved: 0, pending: 0 });
});

test('seriesClaimants: an unanchored row is claimed against by the rows whose windows overlap its own', () => {
  // Reviewer scenario: identical 3x purchases on 05-01 and 05-16, neither row
  // with a purchaseDate; their 3/3 rows post on 07-30 and 08-14. The windows
  // overlap, so each could own a series stored in the other's window.
  const july = { ...unanchoredRow, date: '2026-07-30' };
  const august = { ...unanchoredRow, date: '2026-08-14' };
  assert.deepEqual(seriesClaimants(july, [claimant(august, 'pending')]), { resolved: 0, pending: 1 });
  assert.deepEqual(seriesClaimants(august, [claimant(july, 'skipped_existing')]), { resolved: 1, pending: 0 });

  // The same purchase's other installments are not competitors.
  const sameSeries = [
    claimant({ date: '2026-06-14', installmentCurrent: 1 }, 'imported'),
    claimant({ date: '2026-07-14', installmentCurrent: 2 }, 'skipped_existing'),
  ];
  assert.deepEqual(seriesClaimants(august, sameSeries), { resolved: 0, pending: 0 });

  // Two months apart: the windows no longer overlap.
  assert.deepEqual(seriesClaimants(august, [claimant({ date: '2026-06-14' }, 'pending')]), { resolved: 0, pending: 0 });

  // A purchaseDate row claims when its installment at this position falls in the window.
  const dated = claimant({ purchaseDate: '2026-05-16', installmentCurrent: null, date: '2026-08-10' }, 'imported');
  assert.deepEqual(seriesClaimants(august, [dated]), { resolved: 1, pending: 0 });
  const elsewhere = claimant({ purchaseDate: '2026-04-01', installmentCurrent: null, date: '2026-06-10' }, 'imported');
  assert.deepEqual(seriesClaimants(august, [elsewhere]), { resolved: 0, pending: 0 });

  // Another card, total or value is another series; a cent off is the same.
  assert.deepEqual(
    seriesClaimants(august, [
      claimant({ ...july, cardBrand: 'Visa Caixa' }, 'pending'),
      claimant({ ...july, installmentTotal: 4, installmentCurrent: 3 }, 'pending'),
      claimant({ ...july, amount: 99.5 }, 'pending'),
      claimant({ ...july, amount: 99.33 }, 'pending'),
    ]),
    { resolved: 0, pending: 1 }
  );
});

test('storedSeriesVerdict: the n-th identical purchase needs n stored copies', () => {
  const evidence = (copies: number, resolved: number, pending = 0, hits = copies) => ({
    copies,
    hits,
    claimants: { resolved, pending },
  });
  assert.equal(storedSeriesVerdict(evidence(1, 0), 'automatic'), 'stored');
  // Two different purchases with the same card, value, date and count: the
  // second is NOT already stored just because the first is.
  assert.equal(storedSeriesVerdict(evidence(1, 1), 'automatic'), 'absent');
  assert.equal(storedSeriesVerdict(evidence(1, 1), 'manual'), 'absent');
  assert.equal(storedSeriesVerdict(evidence(2, 1), 'automatic'), 'stored');
  assert.equal(storedSeriesVerdict(evidence(0, 0), 'automatic'), 'absent');
});

test('storedSeriesVerdict: automatic passes leave ambiguous rows in review; the reviewer resolves them in turn', () => {
  // The july row above: one copy in its window, the august row also pending.
  const july = { copies: 1, hits: 1, claimants: { resolved: 0, pending: 1 } };
  assert.equal(storedSeriesVerdict(july, 'automatic'), 'doubt');
  // The reviewer imports july first: no row has taken the copy yet.
  assert.equal(storedSeriesVerdict(july, 'manual'), 'stored');
  // Then august: july took the only copy, so august is booked.
  const august = { copies: 1, hits: 1, claimants: { resolved: 1, pending: 0 } };
  assert.equal(storedSeriesVerdict(august, 'manual'), 'absent');
  assert.equal(storedSeriesVerdict(august, 'automatic'), 'absent');

  // A partially stored series in the window is a doubt for an automatic
  // pass — booking on the reconstructed month would duplicate what is there.
  assert.equal(storedSeriesVerdict({ copies: 0, hits: 1, claimants: { resolved: 0, pending: 0 } }, 'automatic'), 'doubt');
  assert.equal(storedSeriesVerdict({ copies: 0, hits: 1, claimants: { resolved: 0, pending: 0 } }, 'manual'), 'absent');
});

