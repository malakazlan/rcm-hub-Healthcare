export type Theme = 'light' | 'dark';

/** `?theme=light` or `?theme=dark` wins over the setting of the system. */
export function themeOf(search: string, systemIsDark: boolean): Theme {
  const asked = new URLSearchParams(search).get('theme');
  if (asked === 'light' || asked === 'dark') return asked;
  return systemIsDark ? 'dark' : 'light';
}
