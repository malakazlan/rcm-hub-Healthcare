import assert from 'node:assert/strict';
import { test } from 'node:test';
import { themeOf } from './theme.ts';

test('web: the theme is the one of the address, else that of the system', () => {
  assert.equal(themeOf('?theme=dark', false), 'dark');
  assert.equal(themeOf('?theme=light', true), 'light');
  for (const without of ['', '?theme=', '?theme=other', '?other=dark']) {
    assert.equal(themeOf(without, true), 'dark', without);
    assert.equal(themeOf(without, false), 'light', without);
  }
});
