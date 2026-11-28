import Expense from '../models/Expense';
import { BillMapping } from '../models/BillMapping';
import { PluggyAccount } from '../models/PluggyAccount';
import { PluggyTransaction } from '../models/PluggyTransaction';
import { GENERIC_BANK_DESCRIPTIONS, isGenericBankDescription } from '../utils/pluggyUtils';
import { MigrationDefinition } from './types';

// GENERIC_BANK_DESCRIPTIONS name the payment method, not the payee. Each had a
// BillMapping learned from one payment, which the sync then applied to every
// payee: "pagamento de boleto" → estudo/Colégio booked the insurer, the court
// fee and the card bill as school; "deb pix chave" → supermercado/Outros
// booked every pix by key as groceries.

// Only the current and the previous month were checked with the user; older
// rows stay as they are.
export const RESTAGE_SINCE = '2026-10-01';

interface ImportedRow {
  _id: unknown;
  description: string;
  importedExpenseIds?: string[];
}

export const migration: MigrationDefinition = {
  name: '004-bank-generic-mappings',
  description:
    'Devolve para revisão os débitos bancários (boleto / pix por chave) desde 2026-10 que foram importados por um mapeamento genérico, e apaga esses mapeamentos.',

  // The sync no longer auto-imports bank outflows (autoImportsExpenses), so
  // without this the wrongly booked rows would stay booked. A row is restaged
  // only while at least one of its expenses still exists: a row whose expenses
  // the user already deleted was handled by hand and is left alone. The
  // suggestion is cleared rather than copied from the deleted expense — that
  // expense is the wrong category this undoes — so the next sync's suggestion
  // pass fills it from the payee history.
  async run({ dryRun }): Promise<Record<string, number>> {
    const bankAccountIds = (
      await PluggyAccount.find({ kind: 'BANK' }).select('accountId').lean<{ accountId: string }[]>()
    ).map(a => a.accountId);

    const candidates = (
      await PluggyTransaction.find({
        status: 'imported',
        direction: 'outflow',
        accountId: { $in: bankAccountIds },
        date: { $gte: RESTAGE_SINCE },
      })
        .select('description importedExpenseIds')
        .lean<ImportedRow[]>()
    ).filter(row => isGenericBankDescription(row.description));

    const result = { candidates: candidates.length, restaged: 0, expensesDeleted: 0, alreadyDeleted: 0, mappingsDeleted: 0 };

    for (const row of candidates) {
      const ids = row.importedExpenseIds ?? [];
      const live = ids.length
        ? (await Expense.find({ _id: { $in: ids } }).select('_id').lean<{ _id: unknown }[]>()).map(e => e._id)
        : [];
      if (live.length === 0) {
        result.alreadyDeleted++;
        continue;
      }

      // Restage first, then delete. The two writes are not atomic (no
      // transaction on a standalone Mongo), and the reverse order would let a
      // crash in between leave an `imported` row pointing at deleted
      // expenses — which a retry reads as "already deleted by hand" and skips
      // forever. In this order the worst case is a still-visible expense next
      // to a pending row, which the user can see and delete by hand.
      if (!dryRun) {
        await PluggyTransaction.updateOne(
          { _id: row._id, status: 'imported' },
          {
            $set: { status: 'pending' },
            $unset: {
              importedExpenseIds: '',
              suggestedType: '',
              suggestedSubtype: '',
              suggestedBy: '',
              suggestionAttemptedAt: '',
            },
          }
        );
        await Expense.deleteMany({ _id: { $in: live } });
      }
      result.restaged++;
      result.expensesDeleted += live.length;
    }

    const mappingFilter = { description: { $in: GENERIC_BANK_DESCRIPTIONS } };
    result.mappingsDeleted = dryRun
      ? await BillMapping.countDocuments(mappingFilter)
      : (await BillMapping.deleteMany(mappingFilter)).deletedCount;

    return result;
  },
};
