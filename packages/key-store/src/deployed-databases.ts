import { logins, type DeployedDatabase } from '@rcm/schema';
import { keyLogins } from './roles.ts';

/**
 * The databases of the deployed server. This package writes the login files for both, because
 * it knows the roles of both. The users are those that the Dockerfile of the database makes.
 */
export const deployedDatabases: DeployedDatabase[] = [
  { name: 'rcm', logins, release: { map: 'release', user: 'rcm_release' } },
  {
    name: 'rcm_keys',
    logins: keyLogins,
    release: { map: 'keyrelease', user: 'rcm_keys_release' },
  },
];
