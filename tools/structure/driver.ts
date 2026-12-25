/**
 * Product code reaches PostgreSQL through `inScope` of @rcm/data (record 041). The driver
 * is therefore imported in the two packages of the data layer and nowhere else: the one
 * that owns the connections, and the one that migrates and checks the catalogue.
 */
const driver =
  /\bfrom\s+['"]pg(?:-[a-z-]+)?['"]|\b(?:import|require)\s*\(\s*['"]pg(?:-[a-z-]+)?['"]/;

export const importsDriver = (text: string): boolean => driver.test(text);

const mayImport = ['packages/data/src/', 'packages/schema/src/'];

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
