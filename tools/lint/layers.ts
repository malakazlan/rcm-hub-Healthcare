export interface Layer {
  /** The kinds of our own packages that a package of this kind may import. */
  mayImport: readonly Kind[];
  /** What to do instead, shown when it imports something else of ours. */
  message: string;
}

export type Kind =
  | 'contract'
  | 'web'
  | 'ui'
  | 'core'
  | 'data'
  | 'context'
  | 'server'
  | 'tool'
  | 'worker'
  | 'support';

/** Every package states one of these kinds in its package.json: "rcm": { "kind": "..." }. */
export const layers: Record<Kind, Layer> = {
  contract: {
    mayImport: [],
    message: 'A contract package holds only schemas. Move the code to the package that uses it.',
  },
  web: {
    mayImport: ['contract', 'ui'],
    message:
      'A web app reaches the server only through its contract and the API client. Import the type from the contract package.',
  },
  ui: {
    mayImport: ['ui'],
    message: 'Interface components hold no server code and no data access.',
  },
  core: {
    mayImport: ['core', 'contract'],
    message: 'Core packages do not depend on a context. Pass what you need in as a port.',
  },
  data: {
    mayImport: ['core'],
    message: 'Data access does not know the contexts. The context calls it, not the reverse.',
  },
  context: {
    mayImport: ['core', 'contract', 'data', 'context'],
    message: 'Import another context through its package name, never a file inside it.',
  },
  server: {
    mayImport: ['contract', 'core', 'data', 'context', 'server', 'worker'],
    message: 'A server program does not import interface code.',
  },
  // Files under tools/ have this kind without a package.json.
  tool: {
    mayImport: ['tool'],
    message: 'Tools are not part of the product. Product code may not import them.',
  },
  worker: {
    mayImport: ['contract'],
    message: 'A sandboxed child knows only the contract it answers.',
  },
  // What tests need and the product does not, such as a database for one test file.
  support: {
    mayImport: ['core', 'data', 'contract', 'support'],
    message: 'Test support builds on the lower layers only, never on a context or a program.',
  },
};

/** Said to anything but a test or other test support that imports a package of kind `support`. */
export const supportIsForTests = 'Test support is for tests. Product code may not depend on it.';

/** The one contract each web app may import. An app that is not listed may import none. */
export const ownContract: Readonly<Record<string, string>> = {
  'apps/web': 'packages/contract-staff',
  'apps/portal': 'packages/contract-portal',
  'apps/console': 'packages/contract-console',
};

export const isKind = (value: unknown): value is Kind =>
  typeof value === 'string' && Object.hasOwn(layers, value);
