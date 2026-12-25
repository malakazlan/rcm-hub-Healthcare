import '@rcm/ui';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { StartPage } from './start-page.tsx';
import { themeOf } from './theme.ts';

const systemIsDark = matchMedia('(prefers-color-scheme: dark)').matches;
document.documentElement.dataset.theme = themeOf(location.search, systemIsDark);

const place = document.getElementById('root');
if (place) {
  createRoot(place).render(
    <StrictMode>
      <StartPage />
    </StrictMode>,
  );
}
