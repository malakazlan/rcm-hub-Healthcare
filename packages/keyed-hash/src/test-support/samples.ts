import { definePurposes, type Form, type Purpose, type PurposeVersion } from '../index.ts';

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

/** The purposes of a list that has to be right, in their order. */
export function checked(...list: Purpose[]): Purpose[] {
  const result = definePurposes(list);
  if (!result.ok) throw new Error(result.problems.join('\n'));
  return list.map(({ name }) => {
    const found = result.find(name);
    if (found === undefined) throw new Error(`${name} is not found`);
    return found;
  });
}

/** The one purpose of a list, by its versions. */
export function sample(...versions: PurposeVersion[]): Purpose {
  const [only] = checked(purpose('sample', ...versions)) as [Purpose];
  return only;
}
