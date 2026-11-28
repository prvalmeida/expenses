import test from 'node:test';
import assert from 'node:assert/strict';
import { autoImportsExpenses, isGenericBankDescription, receiverKey } from '../lib/utils/pluggyUtils';

test('autoImportsExpenses: only card accounts auto-import; bank outflows stop in review', () => {
  assert.equal(autoImportsExpenses({ kind: 'CREDIT' }), true);
  assert.equal(autoImportsExpenses({ kind: 'BANK' }), false);
});

test('receiverKey: reads the live { type, value } document shape, digits only', () => {
  const raw = {
    paymentData: {
      receiver: {
        documentNumber: { type: 'CNPJ', value: '15.458.345/0001-60' },
        name: 'ESCOLA CANADENSE DE EDUCACAO LTDA',
      },
    },
  };
  assert.equal(receiverKey(raw), 'doc:15458345000160');
});

test('receiverKey: accepts the SDK string shape too', () => {
  assert.equal(receiverKey({ paymentData: { receiver: { documentNumber: '006.849.320-75' } } }), 'doc:00684932075');
});

test('receiverKey: two boletos to different payees get different keys', () => {
  const boleto = (value: string) => ({ paymentData: { receiver: { documentNumber: { type: 'CNPJ', value } } } });
  assert.notEqual(receiverKey(boleto('15.458.345/0001-60')), receiverKey(boleto('61.573.796/0001-66')));
});

test('receiverKey: falls back to the normalized name when there is no usable document', () => {
  assert.equal(
    receiverKey({ paymentData: { receiver: { documentNumber: null, name: '  Luiza  Rossato De Carvalho ' } } }),
    'name:luiza rossato de carvalho'
  );
  assert.equal(
    receiverKey({ paymentData: { receiver: { documentNumber: { type: 'CPF', value: '123' }, name: 'X' } } }),
    'name:x'
  );
});

test('receiverKey: the name fallback folds accents, so one payee keeps one history', () => {
  const byName = (name: string) => receiverKey({ paymentData: { receiver: { name } } });
  assert.equal(byName('JOÃO  Conceição'), 'name:joao conceicao');
  assert.equal(byName('João Conceição'), byName('JOAO CONCEICAO'));
});

test('isGenericBankDescription: matches the payment-method descriptions in any case/spacing, nothing else', () => {
  assert.equal(isGenericBankDescription('PAGAMENTO DE BOLETO'), true);
  assert.equal(isGenericBankDescription('  Deb  Pix   Chave '), true);
  assert.equal(isGenericBankDescription('PAGAMENTO DE BOLETO ALLIANZ'), false);
  assert.equal(isGenericBankDescription('NETFLIX.COM'), false);
});

test('receiverKey: no receiver means no payee (IOF, juros, pix by key without data)', () => {
  assert.equal(receiverKey({ paymentData: { receiver: null } }), undefined);
  assert.equal(receiverKey({ paymentData: null }), undefined);
  assert.equal(receiverKey({}), undefined);
  assert.equal(receiverKey(null), undefined);
  assert.equal(receiverKey({ paymentData: { receiver: { documentNumber: null, name: '  ' } } }), undefined);
});
