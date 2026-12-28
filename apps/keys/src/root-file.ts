import { rootFromFile, type Root } from '@rcm/key-store';

/** The rules for the root file, by how the key store begins to say that one is broken. */
const rules = {
  'it is not there': 'absent',
  'it is not a regular file': 'not_a_file',
  'it belongs to another user': 'owner',
  'its mode gives': 'mode',
  'it changed': 'changed',
};

/** The root, or the word for the rule that its file breaks. */
export function readRoot(path: string): { root: Root } | { broken: string } {
  try {
    return { root: rootFromFile(path) };
  } catch (error) {
    const said = (error as Error).message.replace(`the root file ${path}: `, '');
    const [, broken = 'form'] = Object.entries(rules).find(([rule]) => said.startsWith(rule)) ?? [];
    return { broken };
  }
}
