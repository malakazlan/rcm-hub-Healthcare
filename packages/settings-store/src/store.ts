import type { Answer } from '@rcm/contract-answers';
import { DatabaseError, type ActTransaction, type Transaction } from '@rcm/data';
import {
  productSettings,
  read,
  secondPersonNeeded,
  settingsCatalogue,
  stored,
  weakens,
  type Setting,
  type SettingEntry,
  type Stored,
} from '@rcm/settings';

/** Whose value it is: a practice's, or the firm's when no practice is named. */
export interface Target {
  /** A uuid in small letters. */
  practice?: string;
}

type Is<Word extends Answer, More = unknown> = { readonly answer: Word } & Readonly<More>;

export type InForce =
  | Is<
      'ok',
      {
        /** The stored text; `none` when nothing is in force. */
        text: string;
        value: number | string | null;
        /** 0 when no row decides. */
        version: number;
        from: 'default' | 'firm' | 'practice';
      }
    >
  /** No such setting, or a target that does not fit it or that the scope does not hold. */
  | Is<'not_found'>
  /** A setting of the operator or of an insurer. */
  | Is<'refused'>;

export interface Sent {
  /** Why, in the words of the person: 1 to 1,000 characters. It is kept without the space around it. */
  reason: string;
  /** The version that the person saw in force: 0 for the default. */
  replaces: number;
}

export type Changed =
  | Is<'ok', { changed: true; version: number }>
  /** The value is in force already: nothing was written, and no event either. */
  | Is<'ok', { changed: false; version: number }>
  | Is<'invalid_input', { problem: Extract<Stored, { ok: false }>['reason'] | 'reason' }>
  /** `refused`: the setting is not a firm's to change. `conflict`: another version is in force. */
  | Is<'not_found' | 'refused' | 'conflict' | 'needs_second_person'>;

interface Row {
  value: string;
  version: number;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const longestReason = 1000;

/** The newest row of a key for the firm of the scope, or for one of its practices. */
async function newest(
  tx: Transaction,
  { key }: Setting,
  practice: string | null,
): Promise<Row | undefined> {
  const { firmId } = tx.principal;
  // Ordered by the practice too, which is one: without it the index does not give the order
  // where the practice is empty, and the whole history would be read.
  const [row] = await tx.query<Row>(
    `SELECT value, version FROM settings.setting
      WHERE firm_id = $1 AND key = $2 AND practice_id ${practice === null ? 'IS NULL' : '= $3'}
      ORDER BY practice_id DESC, version DESC LIMIT 1`,
    practice === null ? [firmId, key] : [firmId, key, practice],
  );
  return row;
}

/** The practice of a target that fits the setting and the scope: null for the firm. */
async function practiceOf(
  tx: Transaction,
  { level, practiceMayOverride }: Setting,
  { practice }: Target,
): Promise<{ practice: string | null } | 'not_found'> {
  if (practice === undefined) return level === 'firm' ? { practice: null } : 'not_found';
  if (level === 'firm' && !practiceMayOverride) return 'not_found';
  if (typeof practice !== 'string' || !uuid.test(practice)) return 'not_found';
  // Row security shows a practice of the firm that the scope holds, and no other.
  const rows = await tx.query('SELECT 1 FROM identity.practice WHERE id = $1', [practice]);
  return rows.length === 1 ? { practice } : 'not_found';
}

/** What the reason is kept as, or null when it is none. */
function reasonOf(sent: unknown): string | null {
  if (typeof sent !== 'string' || !sent.isWellFormed() || sent.includes('\0')) return null;
  const reason = sent.trim();
  // In characters, as the table counts them.
  const { length } = Array.from(reason);
  return length >= 1 && length <= longestReason ? reason : null;
}

const isOf = (error: unknown, constraint: string): boolean =>
  error instanceof DatabaseError && error.kind === 'unique' && error.constraint === constraint;

/** The two functions over a list of settings. Only a test gives another list than the product's. */
export function storeOf(entries: readonly SettingEntry[]): {
  inForce: (tx: Transaction, key: string, target?: Target) => Promise<InForce>;
  change: (
    tx: ActTransaction,
    key: string,
    target: Target | undefined,
    input: unknown,
    sent: Sent,
  ) => Promise<Changed>;
} {
  const catalogue = settingsCatalogue(entries);
  if (!catalogue.ok) {
    const [first] = catalogue.problems;
    throw new Error(`the settings are not right: ${first?.key ?? ''} ${first?.code ?? ''}`);
  }
  /** The setting, when a firm or a practice has its own value of it. */
  const found = (key: string): Setting | 'not_found' | 'refused' => {
    const entry = catalogue.find(key);
    if (entry === undefined) return 'not_found';
    return entry.level === 'firm' || entry.level === 'practice' ? entry : 'refused';
  };

  return {
    async inForce(tx, key, target = {}) {
      const entry = found(key);
      if (typeof entry === 'string') return { answer: entry };
      const whose = await practiceOf(tx, entry, target);
      if (typeof whose === 'string') return { answer: whose };

      const { practice } = whose;
      let row = await newest(tx, entry, practice);
      let from: 'firm' | 'practice' = practice === null ? 'firm' : 'practice';
      if (row === undefined && practice !== null && entry.practiceMayOverride) {
        row = await newest(tx, entry, null);
        from = 'firm';
      }
      if (row !== undefined) {
        const { value: text, version } = row;
        return { answer: 'ok', text, value: read(entry, text), version, from };
      }
      const text = String(entry.default);
      const value = text === 'none' ? null : read(entry, text);
      return { answer: 'ok', text, value, version: 0, from: 'default' };
    },

    async change(tx, key, target = {}, input, sent) {
      const entry = found(key);
      if (typeof entry === 'string') return { answer: entry };
      if (entry.change.by === 'release') return { answer: 'refused' };
      const whose = await practiceOf(tx, entry, target);
      if (typeof whose === 'string') return { answer: whose };
      const next = stored(entry, input);
      if (!next.ok) return { answer: 'invalid_input', problem: next.reason };
      const reason = reasonOf(sent.reason);
      if (reason === null) return { answer: 'invalid_input', problem: 'reason' };

      // Of the target's own level: a practice's first value is compared with the default,
      // never with the firm's value, which another person may set.
      const { practice } = whose;
      const { value: text, version } = (await newest(tx, entry, practice)) ?? {
        value: String(entry.default),
        version: 0,
      };
      if (sent.replaces !== version) return { answer: 'conflict' };
      if (secondPersonNeeded(entry, text, next.text)) return { answer: 'needs_second_person' };
      if (next.text === text) return { answer: 'ok', changed: false, version };

      // Nobody holds a right to lock a row that never changes, and before the first change
      // there is none. The unique key is what keeps the judgement true: it was made on
      // `version`, and the row of the next version is taken only while no other writer has
      // written it. An insert beside an open one waits for it. So whoever judged a value that
      // is no longer in force writes nothing.
      const detail = {
        key,
        version: version + 1,
        replaced_version: version,
        weakens: weakens(entry, text, next.text),
      };
      const { firmId, accountId } = tx.principal;
      try {
        // An attempt, so that a refused insert is undone alone.
        await tx.attempt((inner) =>
          inner.query(
            `INSERT INTO settings.setting
               (firm_id, key, practice_id, value, version, replaced_version, weakens, reason,
                written_by, set_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'person', $9)`,
            [
              firmId,
              key,
              practice,
              next.text,
              detail.version,
              detail.replaced_version,
              detail.weakens,
              reason,
              accountId,
            ],
          ),
        );
      } catch (error) {
        if (isOf(error, 'setting_version')) return { answer: 'conflict' };
        // Any other rule of the table that it breaks was ours to keep.
        const isOurs =
          error instanceof DatabaseError && ['unique', 'reference', 'check'].includes(error.kind);
        throw isOurs ? new DatabaseError('defect') : error;
      }
      // Without the value, which can be a telephone number. An event always says its firm.
      await tx.audit({ ...(practice !== null && { practice }), detail });
      return { answer: 'ok', changed: true, version: detail.version };
    },
  };
}

const product = storeOf(productSettings);

/**
 * The value in force of a setting, for the firm of the scope or one of its practices: its
 * newest row, or else the default. Only where a practice may have a value beside the firm's
 * does a practice without one take the firm's. It does not ask whether the caller may see
 * settings: the operation that calls it does. It throws for a stored text that is no value
 * of the setting.
 */
export const inForce = product.inForce;

/**
 * Sets a value that one person may set, in the transaction of an act. It does not ask for the
 * permission of the setting: the operation that calls it does.
 *
 * Only `changed: true` has written, one row and one event. For every other answer, that of a
 * value which is in force already among them, the caller's act writes an event of its own or
 * is no act: an act that leaves no event is undone as failed.
 */
export const change = product.change;
