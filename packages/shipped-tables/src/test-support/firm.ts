import { createHash } from 'node:crypto';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firm, account] = [uuid('fa'), uuid('c1')];

/** The session token of the one person, invented here. */
export const token = createHash('sha256').update('an invented session').digest('base64url');
const hash = createHash('sha256').update(token).digest('hex');

/** A firm with one person and an open session, for an empty database of the product. */
export const firmSql = `
  INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES ('${firm}', 'active', false, 'America/New_York');
  INSERT INTO identity.account (id, firm_id, kind, state)
  VALUES ('${account}', '${firm}', 'firm_user', 'active');
  INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, state)
  VALUES ('${firm}', '${account}', true, 'in_force');
  INSERT INTO identity.session
    (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
  VALUES ('${firm}', '${account}', decode('${hash}', 'hex'),
          clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');`;
