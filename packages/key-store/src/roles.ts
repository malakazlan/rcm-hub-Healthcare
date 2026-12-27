import type { Login, Owner } from '@rcm/schema';

/**
 * The roles of the database of the keys. Roles belong to the whole server, so none has the
 * name of a role of the product, and none of either can enter the database of the other.
 */
export const keyOwners: Owner[] = [{ name: 'rcm_owner_keys' }];

const seconds = (count: number): number => count * 1000;

export const keyLogins: Login[] = [
  {
    name: 'rcm_keys_migration',
    connections: 2,
    limits: {
      statement: seconds(60),
      idleInTransaction: seconds(5),
      transaction: null,
      lockWait: seconds(2),
      deadlock: 500,
    },
    readOnly: false,
    actsAsOwners: true,
    pool: null,
  },
  {
    name: 'rcm_key_service',
    connections: 20,
    // An opening is waited for by a person, and is a few reads of one row each.
    limits: {
      statement: seconds(5),
      idleInTransaction: seconds(5),
      transaction: seconds(10),
      lockWait: seconds(2),
      deadlock: 500,
    },
    readOnly: false,
    actsAsOwners: false,
    pool: { wait: seconds(2), clients: 40 },
  },
];
