import type { Samples } from './rows.ts';

/**
 * What the catalogue cannot tell the generator of rows: a value a check over several
 * columns asks for, or a text that must match a pattern. Written by hand, by table and
 * column. The generator names the column when one is missing here.
 */
export const samples: Samples = {
  'platform.operation': {
    name: () => 'generated.operation',
    release: () => 'a1b2c3d',
  },
  'platform.holiday_list': {
    year: () => '2027',
  },
  'platform.request_key': {
    operation: () => 'generated.request',
  },
  'platform.request_key_outcome': {
    outcome: () => 'done',
  },
  'identity.firm': {
    // Empty only for a closed firm.
    restricted_administration: () => 'false',
  },
  'identity.permission_key': {
    name: (n) => `generated.permission_${String.fromCharCode(97 + (n % 26))}`,
  },
  'identity.permission': {
    data_class: () => 'C1',
  },
  'settings.setting': {
    // The first value of its key: the version it replaced is always one less.
    version: () => '1',
    replaced_version: () => '0',
  },
  'identity.location_setting': {
    // A row that names a practice is of the level of practices.
    level: () => 'practice',
  },
};
