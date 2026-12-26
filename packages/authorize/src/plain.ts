import type { Subject } from './authorize.ts';

/** What a target names, as plain values. */
export interface Named {
  firm: boolean;
  practices: string[];
  records: { type: string; id: string }[];
}

// Each reader below asks for a field once and throws for a value of another form, so that
// a value which answers differently the next time cannot pass one test and fail another.

function fieldsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error('This holds no fields.');
  return value as Record<string, unknown>;
}

function textOf(value: unknown): string {
  if (typeof value !== 'string') throw new Error('This is no text.');
  return value;
}

/** The items of a list. A hole reads as `undefined`, which no item may be. */
function listOf<Item>(value: unknown, itemOf: (held: unknown) => Item): Item[] {
  if (!Array.isArray(value)) throw new Error('This is no list.');
  const list: readonly unknown[] = value;
  const { length } = list;
  const items: Item[] = [];
  for (let index = 0; index < length; index += 1) items.push(itemOf(list[index]));
  return items;
}

/** The person as plain values. */
export function subjectOf(value: unknown): Subject {
  const { firmId, firmState, everyPractice, practices, permissions } = fieldsOf(value);
  if (typeof everyPractice !== 'boolean') throw new Error('This is neither true nor false.');
  return {
    firmId: textOf(firmId),
    firmState: textOf(firmState),
    everyPractice,
    practices: listOf(practices, textOf),
    permissions: listOf(permissions, (held) => {
      const { name, mark } = fieldsOf(held);
      return { name: textOf(name), mark: textOf(mark) };
    }),
  };
}

/** What the target names. A field that is left out names nothing. */
export function namedBy(target: unknown): Named {
  const { firm, practices = [], records = [] } = fieldsOf(target);
  if (firm !== undefined && firm !== true) throw new Error('A target names the firm, or not.');
  return {
    firm: firm === true,
    practices: listOf(practices, textOf),
    records: listOf(records, (held) => {
      const { type, id } = fieldsOf(held);
      return { type: textOf(type), id: textOf(id) };
    }),
  };
}
