import type { Page } from './pages.ts';

export interface Picture {
  file: string;
  address: string;
  width: number;
  height: number;
}

const sizes = [
  { size: 'desktop', width: 1440, height: 900 },
  { size: 'phone', width: 390, height: 844 },
];
const themes = ['light', 'dark'];

/** The pictures of each page: each size in each theme. */
export const plan = (site: string, pages: Page[]): Picture[] =>
  pages.flatMap(({ name, path }) =>
    sizes.flatMap(({ size, width, height }) =>
      themes.map((theme) => {
        const address = new URL(path, site);
        address.searchParams.set('theme', theme);
        return { file: `${name}-${size}-${theme}.png`, address: address.href, width, height };
      }),
    ),
  );
