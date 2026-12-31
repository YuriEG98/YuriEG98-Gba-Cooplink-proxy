import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_VERSION, compareVersions, shouldShowUpdate } from '../public/version.mjs';

test('versión actual 1.1.5', () => assert.equal(APP_VERSION, '1.1.5'));
test('avisa si el servidor anuncia una versión superior', () => {
  assert.equal(shouldShowUpdate('1.0.0', { version: '1.0.1' }), true);
  assert.equal(shouldShowUpdate('1.0.0', { version: '1.1.0' }), true);
  assert.equal(shouldShowUpdate('1.0.0', { version: '2.0.0' }), true);
});
test('no avisa con la misma o una inferior', () => {
  assert.equal(shouldShowUpdate('1.0.0', { version: '1.0.0' }), false);
  assert.equal(shouldShowUpdate('1.0.0', { version: '0.9.9' }), false);
  assert.equal(shouldShowUpdate('1.0.0', null), false);
});
test('comparación semver', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
});

test('misma versión con sello más nuevo también avisa (republicaciones)', () => {
  assert.equal(shouldShowUpdate('1.1.5', { version: '1.1.5', build: '20261219-1600' }, '20261219-1511'), true);
  assert.equal(shouldShowUpdate('1.1.5', { version: '1.1.5', build: '20261219-1511' }, '20261219-1511'), false);
  assert.equal(shouldShowUpdate('1.1.5', { version: '1.1.5', build: '20261219-1400' }, '20261219-1511'), false);
  assert.equal(shouldShowUpdate('1.1.5', { version: '1.1.5' }, '20261219-1511'), false);
});
