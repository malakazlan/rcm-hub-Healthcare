/** A registry by its host name, the name in it, and what the image is: never a tag. */
const image =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::(?<port>[1-9]\d{0,4}))?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;
const isImage = (value: string): boolean => {
  const found = image.exec(value);
  return found !== null && Number(found.groups?.port ?? 1) <= 65_535;
};
const imageForm = 'is not <registry>/<name>@sha256:<64 hexadecimal digits, small letters>';
/** These are the networks that every Docker has, and they are not a proxy's own. */
const ofDocker = ['host', 'none', 'bridge', 'default'];

/** The values that the Compose file asks for: what each must be, and what is said if it is not. */
const values: { name: string; isRight: (value: string) => boolean; form: string }[] = [
  { name: 'RCM_DATABASE_IMAGE', isRight: isImage, form: imageForm },
  { name: 'RCM_APPLICATION_IMAGE', isRight: isImage, form: imageForm },
  {
    name: 'RCM_BUILD',
    isRight: (value) => /^[0-9a-f]{7,40}$/.test(value),
    form: 'is not the hash of a commit',
  },
  {
    name: 'RCM_PROXY_NETWORK',
    isRight: (value) => /^[A-Za-z0-9][\w.-]*$/.test(value) && !ofDocker.includes(value),
    form: "is not the name of a network of the proxy's own",
  },
];

/** What is wrong with the values that are given. It names each, and never repeats a value. */
export const faultsOfValues = (given: Record<string, string | undefined>): string[] =>
  values
    .filter(({ name, isRight }) => !isRight(given[name] ?? ''))
    .map(({ name, form }) => `${name} ${form}`);
