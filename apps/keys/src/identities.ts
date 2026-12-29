export type Operation =
  | 'firm.create'
  | 'practice.create'
  | 'leaf.fetch'
  | 'platform_hash.fetch'
  | 'object.new'
  | 'object.open'
  | 'object.move';

export interface Grant {
  operations: readonly Operation[];
  /** Which leaf keys of a firm it is given by `leaf.fetch`. */
  leaf: readonly ('data' | 'hash')[];
}

export type Identities = Readonly<Record<string, Grant>>;

/** A copy of a table, which nothing can change while the program runs. */
export const fixed = (table: Identities): Identities =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(table).map(([name, { operations, leaf }]) => [
        name,
        Object.freeze({
          operations: Object.freeze([...operations]),
          leaf: Object.freeze([...leaf]),
        }),
      ]),
    ),
  );

/** Who may ask, by the name of the process, and for what. Any other name is refused. */
export const identities = fixed({
  // The file service runs within it, and asks for the keys of the objects.
  api: {
    operations: ['firm.create', 'practice.create', 'leaf.fetch', 'object.new', 'object.open'],
    leaf: ['data', 'hash'],
  },
});
