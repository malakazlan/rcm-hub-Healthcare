import { hashesFor } from '../hash.ts';
import type { Form, Purpose, PurposeVersion } from '../index.ts';
import { checkedPurposes } from '../purpose.ts';

/** One version, live and with key version 1 unless something else is asked for. */
export const version = (
  fields: Readonly<Record<string, Form>>,
  other: Partial<PurposeVersion> = {},
): PurposeVersion => ({
  keyVersion: 1,
  fields: Object.entries(fields).map(([name, form]) => ({ name, form })),
  live: true,
  ...other,
});

export const purpose = (name: string, ...versions: PurposeVersion[]): Purpose => ({
  name,
  key: 'firm',
  versions,
});

const samples = new Set<Purpose>();

/** The hash functions of the product, made for the samples of the tests in place of its list. */
export const { hashOf, hashesOf, shortOf, shortsOf, isHashOf } = hashesFor({
  ok: true,
  find: () => undefined,
  holds: (one) => samples.has(one),
});

/** The purposes of a list that has to be right, in their order. */
export function checked(...list: readonly Purpose[]): Purpose[] {
  const { purpose: found } = hashesFor(checkedPurposes(list));
  return list.map(({ name }) => {
    samples.add(found(name));
    return found(name);
  });
}

/** The one purpose of a list, by its versions. */
export function sample(...versions: PurposeVersion[]): Purpose {
  const [only] = checked(purpose('sample', ...versions)) as [Purpose];
  return only;
}
