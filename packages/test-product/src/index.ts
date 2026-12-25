import {
  logins,
  migrate,
  migrationsFolder,
  owners,
  renderBootstrap,
  renderPooler,
  renderPoolerUsers,
  tables,
  type Login,
} from '@rcm/schema';
import { poolerPlace, type Pooler, type Server } from '@rcm/test-db';

export { tables } from '@rcm/schema';

/**
 * A new database of a test server as a deployment makes it: the roles, then every
 * migration by the real run, with its key. It holds no row of a customer.
 */
export async function productDatabase(server: Server): Promise<string> {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  await migrate({ url: server.url(name, 'rcm_migration'), folder: migrationsFolder, tables });
  return name;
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
