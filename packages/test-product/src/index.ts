import {
  applyRows,
  logins,
  migrate,
  migrationsFolder,
  owners,
  renderBootstrap,
  renderPooler,
  renderPoolerUsers,
  tables,
  type ActionRow,
  type Login,
  type ReleaseRows,
} from '@rcm/schema';
import { poolerPlace, type Pooler, type Server } from '@rcm/test-db';

export { tables } from '@rcm/schema';
export {
  enrolledPasskey,
  keptChallenge,
  signedIn,
  type Ask,
  type Ceremony,
  type EnrolledPasskey,
  type SignedIn,
} from './sign-in.ts';
export { isReached, reachOf, releasedDatabase, type Person, type Released } from './released.ts';

/**
 * A new database of a test server as a deployment makes it: the roles, then every
 * migration by the real run, with its key. It holds no row of a customer. `now` is the
 * day of the deployment, for a test whose rows are of a month it names.
 */
export async function productDatabase(server: Server, now?: Date): Promise<string> {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  await migrate({
    url: server.url(name, 'rcm_migration'),
    folder: migrationsFolder,
    tables,
    // The months of the monthly tables are made from this day on: today, unless a test
    // that brings rows of a month of its own says which.
    ...(now === undefined ? {} : { now }),
  });
  return name;
}

/** The commit of an invented release. */
const release = 'a1b2c3d';

/**
 * Brings operations, actions and step kinds into the database as a release does. The
 * actions that are there already, of a migration or of an earlier call, stay in the list: a
 * test names its own alone. A test that queues no step names no kinds, and one that writes
 * permissions and roles of its own brings none. Whom the kinds of notice tell is brought
 * where an act of the test raises one.
 */
export async function bringRows(
  server: Server,
  database: string,
  {
    operations,
    actions,
    stepKinds = [],
    access,
    recipients,
  }: Omit<ReleaseRows, 'stepKinds'> & Partial<Pick<ReleaseRows, 'stepKinds'>>,
): Promise<void> {
  const there = JSON.parse(
    server.sql(
      database,
      `SELECT coalesce(json_agg(json_build_object(
                'code', code, 'class', class, 'detailKeys', detail_keys, 'retired', retired)), '[]')
         FROM audit.action`,
    ),
  ) as ActionRow[];
  const named = new Set(actions.map(({ code }) => code));
  await applyRows(
    server.url(database, 'rcm_migration'),
    {
      operations,
      actions: [...actions, ...there.filter(({ code }) => !named.has(code))],
      stepKinds,
      ...(access === undefined ? {} : { access }),
      ...(recipients === undefined ? {} : { recipients }),
    },
    release,
  );
}

/**
 * The pooler in front of a test server, with the configuration the product generates.
 * `sized` changes a role for the test, such as a pool small enough to be exhausted.
 */
export function productPooler(
  server: Server,
  sized: (login: Login) => Login = (login) => login,
): Promise<Pooler> {
  const roles = logins.map(sized);
  return server.startPooler({
    // The test server holds invented rows and no password: see `startServer`.
    config: renderPooler(roles, {
      ...poolerPlace,
      login: { auth_type: 'trust', auth_file: `${poolerPlace.folder}/users.txt` },
    }),
    users: renderPoolerUsers(roles),
  });
}
