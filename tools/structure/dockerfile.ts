const words = String.raw`(?: (?:'[\w ./:=,-]*'|[\w./:=,-]+))*`;
const plain = new RegExp(`^${words}$`);

/** The commands a build may run, each with what may follow it. Everything else is refused. */
const commands: Record<string, RegExp> = {
  set: /^ -eu$/,
  cd: plain,
  echo: plain,
  sha256sum: /^ --check --strict$/,
  sha512sum: /^ --check --strict$/,
  dpkg: /^ --install(?: [\w.-]+)+$/,
  rm: plain,
  groupadd: plain,
  useradd: plain,
  usermod: plain,
  // Its other forms can start a program of their own.
  install: new RegExp(`^ --directory${words}$`),
};

/** Instructions that bring nothing into the image: FROM, COPY and RUN are looked at below. */
const others = 'USER WORKDIR ENTRYPOINT CMD STOPSIGNAL HEALTHCHECK ARG ENV LABEL'.split(' ');

/** The instructions as the builder reads them: a comment goes, a line that goes on is one. */
const instructionsOf = (text: string): string[] =>
  text
    .split('\n')
    .filter((line) => !/^\s*(#|$)/.test(line))
    .join('\n')
    .replaceAll(/\\ *\n/g, '')
    .split('\n')
    .filter((line) => line !== '');

function faultsOfCopy(rest: string): string[] {
  const parts = rest.trim().split(/ +/);
  const refused = parts.slice(0, -1).filter(
    // A source is a plain path inside the folder that the image is built from.
    (part) =>
      !/^--ch(mod|own)=[\w:]+$/.test(part) &&
      (!/^\w[\w./-]*$/.test(part) || part.split('/').includes('..')),
  );
  return refused.map((part) => `COPY takes no ${part}`);
}

function faultsOfRun(rest: string, packages: string[]): string[] {
  const steps = rest.split(/;|&&|\|/).map((step) => step.trim());
  const refused = steps.filter((step) => {
    const word = step.split(' ')[0] ?? '';
    const args = step.slice(word.length);
    if (!Object.hasOwn(commands, word) || !commands[word]?.test(args)) return true;
    const files = word === 'dpkg' ? args.split(' ').slice(2) : [];
    return files.some((file) => !packages.includes(file));
  });
  return [
    ...refused.map((step) => `RUN takes no ${step}`),
    // Without it a build goes on after a checksum that is not the pinned one.
    ...(steps[0] === 'set -eu' ? [] : ['RUN begins with set -eu']),
  ];
}

/**
 * What a Dockerfile holds beyond the list of what one of ours may hold: nothing, for a file
 * that takes its parts by their pins and from the folder it is built in, and nowhere else.
 */
export function faultsOf(text: string, pins: { image: string; packages: string[] }): string[] {
  const directives = text.match(/^\s*#\s*\w+\s*=.*$/gm) ?? [];
  const unreadable = text.match(/[^\n\x20-\x7e]/g) ?? [];
  const instructions = instructionsOf(text);
  const from = instructions.filter((line) => /^FROM\b/.test(line));
  const first = `FROM ${pins.image}`;
  return [
    ...directives.map((line) => `a directive: ${line}`),
    ...unreadable.map((sign) => `a sign that hides: ${JSON.stringify(sign)}`),
    ...(from.length === 1 && instructions[0] === first
      ? []
      : [`FROM is there once, before all else, by the pin: ${from.join(', ')}`]),
    ...instructions.flatMap((line) => {
      const [, name = '', rest = ''] = /^([A-Z]+)(?: (.*))?$/.exec(line) ?? [];
      if (name === 'FROM' || others.includes(name)) return [];
      if (name === 'COPY') return faultsOfCopy(rest);
      if (name === 'RUN') return faultsOfRun(rest, pins.packages);
      return [`no instruction of ours: ${line}`];
    }),
  ];
}
