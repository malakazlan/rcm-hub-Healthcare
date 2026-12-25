import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findBrowser } from './browser.ts';
import { pages } from './pages.ts';
import { plan } from './plan.ts';

test('screens: four pictures are planned for each listed page', () => {
  assert.deepEqual(plan('http://127.0.0.1:1', [{ name: 'start', path: '/' }]), [
    {
      file: 'start-desktop-light.png',
      address: 'http://127.0.0.1:1/?theme=light',
      width: 1440,
      height: 900,
    },
    {
      file: 'start-desktop-dark.png',
      address: 'http://127.0.0.1:1/?theme=dark',
      width: 1440,
      height: 900,
    },
    {
      file: 'start-phone-light.png',
      address: 'http://127.0.0.1:1/?theme=light',
      width: 390,
      height: 844,
    },
    {
      file: 'start-phone-dark.png',
      address: 'http://127.0.0.1:1/?theme=dark',
      width: 390,
      height: 844,
    },
  ]);
  assert.ok(pages.length > 0);
  const files = plan('http://127.0.0.1:1', pages).map(({ file }) => file);
  assert.equal(new Set(files).size, pages.length * 4);
  // A page that has an address of its own keeps it.
  assert.equal(
    plan('http://127.0.0.1:1', [{ name: 'a', path: '/a?tab=b' }])[0]?.address,
    'http://127.0.0.1:1/a?tab=b&theme=light',
  );
});

test('screens: the browser is the one of BROWSER_BIN, else the first in the usual places', () => {
  const only =
    (...present: string[]) =>
    (path: string): boolean =>
      present.includes(path);
  const edge = '/opt/microsoft/msedge/msedge';
  const chrome = '/usr/bin/google-chrome';
  assert.equal(findBrowser({}, 'linux', only(edge, chrome)), edge);
  assert.equal(findBrowser({}, 'linux', only(chrome)), chrome);
  assert.equal(findBrowser({ BROWSER_BIN: '/b' }, 'linux', only('/b', chrome)), '/b');
  // A wrong setting is an error to correct, not a reason to use another browser.
  assert.equal(findBrowser({ BROWSER_BIN: '/b' }, 'linux', only(chrome)), null);
  assert.equal(findBrowser({}, 'linux', only()), null);
});
