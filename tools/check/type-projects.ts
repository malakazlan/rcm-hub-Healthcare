/** The root project, then the packages that state their own: those of web code. */
export const typeProjects = (files: string[]): string[] => [
  'tsconfig.json',
  ...files.filter((path) => /^(?:apps|packages|workers)\/[^/]+\/tsconfig\.json$/.test(path)),
];
