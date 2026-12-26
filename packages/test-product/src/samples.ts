import type { Samples } from './rows.ts';

/**
 * What the catalogue cannot tell the generator of rows: a value a check over several
 * columns asks for, or a text that must match a pattern. Written by hand, by table and
 * column. The generator names the column when one is missing here.
 */
export const samples: Samples = {
  'platform.request_key': {
    operation: () => 'generated.request',
    // Both or neither: a settled row, so that an update has a value to write again.
    outcome: () => 'done',
    made: () => '{}',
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
  'identity.location_setting': {
    // A row that names a practice is of the level of practices.
    level: () => 'practice',
  },
};
