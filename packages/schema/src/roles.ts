/**
 * Every database role of the product, declared once. `bootstrap.sql` is generated from this
 * file and the live roles are compared with it, so a role or a limit exists nowhere else.
 * A role is added here by the change that first uses it.
 */

/** Milliseconds; `null` is no limit. The limits of one role, enforced by the database. */
export interface Limits {
  statement: number | null;
  idleInTransaction: number | null;
  transaction: number | null;
  lockWait: number | null;
  /**
   * How long a transaction waits for a lock before the database looks for a deadlock.
   * Always below `lockWait`: otherwise the wait ends first, and a deadlock is told as a
   * lock that was busy. The database looks once in a wait, so this is far below it.
   */
  deadlock: number;
}

/** Owns tables or functions and can never log in. */
export interface Owner {
  name: string;
}

export interface Login {
  name: string;
  connections: number;
  limits: Limits;
  /** A transaction of this role cannot write unless it asks to, and it holds no write right. */
  readOnly: boolean;
  /** Only the migration login is a member of anything: of every owner, to act as it. */
  actsAsOwners: boolean;
  /**
   * A role that works under a scope reaches the database through the pooler: its pool is
   * as large as `connections`, and a caller waits this long for one, in milliseconds, before
   * it is told "busy". `clients` is how many callers of the role may be connected to the
   * pooler at once, so that one role cannot take the places of another. `null` logs in to
   * PostgreSQL directly and is refused by the pooler.
   */
  pool: { wait: number; clients: number } | null;
  /**
   * No process of the deployment is this login yet, so the deployed files give it no door and
   * count none of its connections. It then has neither a pool nor the acts of an owner.
   */
  undeployed?: true;
}

const seconds = (count: number): number => count * 1000;

const screen: Limits = {
  statement: seconds(10),
  idleInTransaction: seconds(5),
  transaction: seconds(15),
  lockWait: 300,
  deadlock: 100,
};

/** The limits of what runs in the background, in steps (`03` table 6.4, record 055). */
const background: Limits = {
  statement: seconds(30),
  idleInTransaction: seconds(5),
  transaction: seconds(60),
  lockWait: seconds(10),
  deadlock: seconds(1),
};

/**
 * One group of the processes that run the steps of firms' jobs. A step opens for the login that
 * its kind is registered to and for no other: `platform.scope_begin_step` holds the same names.
 */
const jobLogin = (name: string, connections: number): Login => ({
  name,
  connections,
  limits: background,
  readOnly: false,
  actsAsOwners: false,
  // A step that finds no connection goes back to its queue (record 031 point 5).
  pool: { wait: seconds(10), clients: 2 * connections },
});

/**
 * The first owns the schemas and every table of the product. The second owns the key of
 * the scope and the functions that sign and read one (record 002), so the first cannot
 * read that key. As the owner of the schema it could still drop what stands there; for
 * that reason nothing runs as the first owner but a migration, and the catalogue check
 * reports a function with its owner's rights that belongs to it.
 */
export const owners: Owner[] = [
  { name: 'rcm_owner_tables' },
  { name: 'rcm_owner_scope' },
  // The function that writes audit events, the only writer of their tables (record 005).
  { name: 'rcm_owner_audit' },
  // The functions of the queue, the only door to the jobs and their steps (record 014).
  { name: 'rcm_owner_queue' },
  // The functions that write and read received files, which no login may do itself (SR-P4-029).
  { name: 'rcm_owner_files' },
  // The functions that list and end sessions, which no login may do itself (record 004).
  { name: 'rcm_owner_session' },
  // The functions that say who may see which practice, the only writers of it (record 003).
  { name: 'rcm_owner_access' },
  // The function that keeps a notice for its readers, the only writer of them (record 014).
  { name: 'rcm_owner_notice' },
  // The functions of the short-lived store, the only door to its tables (record 056).
  { name: 'rcm_owner_short' },
];

/**
 * The roles of the database of the keys, which stands on the same server. Its own package
 * declares them, and a test there holds this list to its roles. Here they are known, so
 * that the check can say that none of them reaches anything of the product.
 */
export const neighbours: string[] = ['rcm_owner_keys', 'rcm_keys_migration', 'rcm_key_service'];

export const logins: Login[] = [
  {
    name: 'rcm_migration',
    connections: 2,
    // No limit on the whole transaction, because a file may hold many statements. One
    // statement, an online index build among them, is ended after a minute: a build that
    // needs longer needs a decision first, not a silent wait.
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
    name: 'rcm_application',
    connections: 60,
    limits: screen,
    readOnly: false,
    actsAsOwners: false,
    pool: { wait: seconds(2), clients: 120 },
  },
  // Asks whose session a token names, before a request is read, and nothing else (record 004). The
  // server holds it beside the one above, so its callers are as many as two servers at a change.
  {
    name: 'rcm_resolve',
    connections: 5,
    limits: screen,
    readOnly: false,
    actsAsOwners: false,
    pool: { wait: seconds(2), clients: 10 },
  },
  // Opens a session for whoever has a passkey, by its four functions, and reaches nothing else
  // (record 004). It logs in directly: only the sign-in program will hold it.
  {
    name: 'rcm_sign_in',
    connections: 4,
    limits: screen,
    readOnly: false,
    actsAsOwners: false,
    pool: null,
    undeployed: true,
  },
  {
    name: 'rcm_emergency',
    connections: 2,
    limits: screen,
    readOnly: true,
    actsAsOwners: false,
    pool: { wait: seconds(2), clients: 4 },
  },
  // Hands out the steps of the queue and sweeps after them. What it cannot do now it asks for
  // again at its next round, so it waits neither long for a lock nor for a connection.
  {
    name: 'rcm_queue',
    connections: 3,
    limits: { ...background, lockWait: seconds(2) },
    readOnly: false,
    actsAsOwners: false,
    pool: { wait: seconds(2), clients: 6 },
  },
  jobLogin('rcm_job_interactive', 6),
  jobLogin('rcm_job_normal', 4),
  jobLogin('rcm_job_bulk', 4),
];
