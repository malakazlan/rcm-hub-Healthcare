import { keysNotConnected, type UploadPorts } from '@rcm/file-service';
import { openKeyClient, type KeyClient, type KeyClientOptions } from '@rcm/key-client';
import type { KeySettings } from './settings.ts';

/** The keys that the files are sealed and known by. */
export type KeyPorts = Pick<UploadPorts, 'keys' | 'hashKeys'>;

/** The two ports of the file service, over the client of the key service. */
export const filePortsOver = (
  client: Pick<KeyClient, 'newKey' | 'openKey' | 'hashKeys'>,
): KeyPorts => ({
  keys: { newKey: client.newKey, openKey: client.openKey },
  hashKeys: {
    async hashKeys(firm) {
      const answer = await client.hashKeys(firm);
      if (answer.ok) return answer;
      // The port knows a firm that has no keys, and keys that cannot be had just now. A refusal
      // is no silence: it lasts until somebody acts, and for a firm without keys, as one whose
      // keys are destroyed or are not given to this server is here, the upload writes a line.
      return { ok: false, reason: answer.reason === 'unavailable' ? 'unavailable' : 'not_found' };
    },
  },
});

/** The keys of this server for as long as it runs. Without settings it has none. */
export function keyPorts(
  settings: KeySettings | null,
  told: KeyClientOptions['told'],
): KeyPorts & { close: () => void } {
  if (settings === null) {
    return { keys: keysNotConnected, hashKeys: keysNotConnected, close: () => undefined };
  }
  const client = openKeyClient({ ...settings, clock: () => performance.now(), told });
  return { ...filePortsOver(client), close: client.close };
}
