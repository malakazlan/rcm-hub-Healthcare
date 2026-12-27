/**
 * Product code reaches PostgreSQL through `inScope` of @rcm/data (record 041). The driver
 * is therefore imported in the two packages of the data layer and nowhere else: the one
 * that owns the connections, and the one that migrates and checks the catalogue. And in
 * the package of the keys, whose own database has no scope to open and holds no row of the
 * product.
 */
const between = String.raw`(?:\s|/\*.*?\*/)*`;
const driver = new RegExp(
  // The driver or a package of its family, or a file inside one, however it is quoted.
  String.raw`\b(?:from|import|require)${between}\(?${between}['"\`]pg(?:-[a-z-]+)?(?:/[^'"\`]*)?['"\`]`,
  's',
);

export const importsDriver = (text: string): boolean => driver.test(text);

const mayImport = ['packages/data/src/', 'packages/schema/src/', 'packages/key-store/src/'];

/** Sources of the product and its tools; tests and their support open their own connections. */
export const isDriverScanned = (path: string): boolean =>
  /^(?:apps|packages|workers|tools)\/.*\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) &&
  !/\.test\.[a-z]+$/.test(path) &&
  !path.includes('/test-support/');

/** What is wrong with each file that imports the driver outside the data layer. */
export const driverOutside = (paths: string[], read: (path: string) => string): string[] =>
  paths
    .filter((path) => !mayImport.some((folder) => path.startsWith(folder)))
    .filter((path) => importsDriver(read(path)))
    .map((path) => `${path}: imports the database driver: reach the database through @rcm/data`);
