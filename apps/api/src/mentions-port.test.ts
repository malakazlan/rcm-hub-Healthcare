import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mentionsPort } from './test-support/mentions-port.ts';

test('port search: a port that was written is found, whatever stands around it [NFR-SEC-03]', () => {
  for (const text of [
    '6432',
    '127.0.0.1:6432',
    'port=6432',
    'postgres://rcm_application@pooler:6432/rcm',
    'connect to 6432 failed',
    '{"port":6432,"why":"ECONNREFUSED"}',
    '{"port":"6432"}',
    'first line\n6432\nlast line',
    '9643228d-1c5e-4b7a-8f3d-2a9b6c4e1d70 127.0.0.1:6432',
  ]) {
    assert.equal(mentionsPort(text, 6432), true, text);
  }
  // As the address of a database holds it, too.
  assert.equal(mentionsPort('127.0.0.1:32817', '32817'), true);
  assert.equal(mentionsPort('127.0.0.1:32817', 6432), false);
});

test("port search: a port's digits inside an identifier or a longer number are not the port", () => {
  for (const text of [
    '',
    '9643228d-1c5e-4b7a-8f3d-2a9b6c4e1d70',
    '1c5e2a9b-6432-4b7a-8f3d-2a9b6c4e1d70',
    '1c5e2a9b-4b7a-4d21-6432-2a9b6c4e1d70',
    '{"request":"1c5e2a9b-4b7a-4d21-8f3d-64326c4e1d70"}',
    '{"request":"1c5e2a9b-4b7a-4d21-8f3d-2a9b6c4e6432"}',
    'a6432f',
    'sha256:6432f0',
    'sha256 0fa6432',
    '164321',
    '64321',
    '16432',
  ]) {
    assert.equal(mentionsPort(text, 6432), false, text);
  }
});
