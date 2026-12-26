import { render, type Table } from '@rcm/schema';
import type { Samples } from '../rows.ts';

const base = { dataClass: 'C3', erase: { with: 'firm' }, export: true } as const;
const every = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] satisfies Table['rights'][string];

/**
 * One table of each shape, with every right its shape allows the application, so that
 * the write probes run for real. They exist in the test database only.
 */
export const shapeTables: Table[] = [
  {
    ...base,
    name: 'sample.letterhead',
    kind: 'editable',
    shape: { by: 'tenant' },
    // A firm has one row, made with the firm: nobody adds or removes one.
    rights: { rcm_application: ['SELECT', 'UPDATE'] },
    writableColumns: 'all',
    text: { note: 'firm' },
  },
  {
    ...base,
    name: 'sample.folder',
    kind: 'editable',
    shape: { by: 'firm', permission: 'sample.folder.manage' },
    rights: { rcm_application: every },
    writableColumns: 'all',
    text: { label: 'firm' },
  },
  {
    ...base,
    name: 'sample.paper',
    kind: 'editable',
    shape: { by: 'practice' },
    rights: { rcm_application: every, rcm_emergency: ['SELECT'] },
    writableColumns: 'all',
    text: { label: 'firm', about: 'person' },
  },
  {
    ...base,
    name: 'sample.preference',
    kind: 'editable',
    shape: { by: 'account', column: 'account_id' },
    rights: { rcm_application: every },
    writableColumns: 'all',
    text: { note: 'firm' },
  },
  {
    ...base,
    name: 'sample.server_key',
    kind: 'technical',
    shape: { by: 'none' },
    rights: {},
    erase: { kept: 'it is of the server, not a row of a firm' },
    export: { not: 'a secret of the server' },
    text: { note: 'secret' },
  },
  {
    name: 'sample.word_list',
    kind: 'fact',
    shape: { by: 'platform', reason: 'a list of the test; no firm has a row in it' },
    rights: { rcm_application: ['SELECT'], rcm_emergency: ['SELECT'] },
    dataClass: 'C1',
    erase: { kept: 'nothing of a customer is in it' },
    export: { not: 'nothing of a firm is in it' },
    text: { word: 'code' },
  },
];

/** The tables themselves. Their policies and rights are made by the generator of the product. */
export const shapeSql = `
SET ROLE rcm_owner_tables;
CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application, rcm_emergency;
CREATE TABLE sample.letterhead (
  id uuid PRIMARY KEY REFERENCES identity.firm (id),
  note text NOT NULL
);
CREATE TABLE sample.folder (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  label text NOT NULL,
  UNIQUE (firm_id, id),
  CONSTRAINT folder_label UNIQUE (firm_id, label)
);
CREATE TABLE sample.paper (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  label text NOT NULL,
  about text NOT NULL,
  FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT paper_folder FOREIGN KEY (firm_id, folder_id) REFERENCES sample.folder (firm_id, id),
  CONSTRAINT paper_label UNIQUE (firm_id, label)
);
CREATE TABLE sample.preference (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  account_id uuid NOT NULL,
  note text NOT NULL,
  FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id)
);
CREATE TABLE sample.server_key (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  note text NOT NULL
);
CREATE TABLE sample.word_list (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  word text NOT NULL UNIQUE
);
${shapeTables.map((table) => render(table)).join('\n')}
RESET ROLE;
`;

/** Nothing of these tables needs a sample: every column can be made from the catalogue. */
export const shapeSamples: Samples = {};
