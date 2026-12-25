export interface Page {
  /** Starts the names of its pictures. */
  name: string;
  path: string;
}

export const pages: Page[] = [{ name: 'start', path: '/' }];
