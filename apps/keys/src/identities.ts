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

/** Who may ask, by the name of the process, and for what. Any other name is refused. */
export const identities: Readonly<Record<string, Grant>> = {
  api: { operations: ['firm.create', 'practice.create', 'leaf.fetch'], leaf: ['data', 'hash'] },
};
