// Pruebas unitarias de la guardia de android/build.sh (Chati m272/m273,
// integrada en m276-m278; la integracion con build.sh va en
// test/build-sh-integracion.test.mjs). Ejercitan
// android/tools/check_build_metadata.py en los tres modos, positivo y
// negativo (versionName, versionCode, package y BUILD_STAMP incorrectos),
// sin compilar ni firmar APK.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const guard = join(root, 'android/tools/check_build_metadata.py');
const versionFile = join(root, 'public/version.mjs');

const MODES = {
  normal: { name: '1.1.6', code: '10106', pkg: 'com.yuri.gbacooplink', stamp: '20261231-1602' },
  beta: { name: '1.1.6-beta', code: '10155', pkg: 'com.yuri.gbacooplink.beta', stamp: '20261231-1602' },
  pruebas: { name: '1.1.5-pruebas', code: '10106', pkg: 'com.yuri.gbacooplink.pruebas', stamp: '20261231-1413' },
};

function runGuard(mode, { name, code, pkg, stamp, assetsName, assetsCode, assetsStamp }) {
  const dir = mkdtempSync(join(tmpdir(), 'guardia-'));
  const manifest = join(dir, 'AndroidManifest.xml');
  writeFileSync(manifest, `<manifest package="${pkg}"></manifest>`);
  const assetsVersion = join(dir, 'version.mjs');
  writeFileSync(assetsVersion,
    `export const APP_VERSION = '${assetsName ?? name}';\n`
    + `export const APP_VERSION_CODE = ${assetsCode ?? code};\n`
    + `export const BUILD_STAMP = '${assetsStamp ?? stamp}';\n`);
  try {
    const out = execFileSync('python3', [
      guard, '--mode', mode, '--manifest', manifest,
      '--version-file', versionFile,
      '--assets-version-file', assetsVersion,
      '--expected-stamp', stamp,
      '--version-code', code, '--version-name', name,
    ], { encoding: 'utf8' });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String(e.stderr || e.stdout || e.message) };
  }
}

for (const [mode, good] of Object.entries(MODES)) {
  test(`guardia ${mode}: metadatos correctos pasan e imprimen el package real`, () => {
    const r = runGuard(mode, good);
    assert.equal(r.ok, true, r.out);
    assert.match(r.out, new RegExp(`paquete ${good.pkg.replaceAll('.', '\\.')}`));
  });

  test(`guardia ${mode}: versionName incorrecto falla`, () => {
    const r = runGuard(mode, { ...good, name: '9.9.9' });
    assert.equal(r.ok, false);
    assert.match(r.out, /versionName/);
  });

  test(`guardia ${mode}: versionCode incorrecto falla`, () => {
    const r = runGuard(mode, { ...good, code: '99999' });
    assert.equal(r.ok, false);
    assert.match(r.out, /versionCode/);
  });

  test(`guardia ${mode}: package incorrecto en el manifiesto falla`, () => {
    const r = runGuard(mode, { ...good, pkg: 'com.ejemplo.otro' });
    assert.equal(r.ok, false);
    assert.match(r.out, /package real com\.ejemplo\.otro/);
  });

  test(`guardia ${mode}: package de otro modo falla`, () => {
    const other = Object.entries(MODES).find(([m]) => m !== mode)[1];
    const r = runGuard(mode, { ...good, pkg: other.pkg });
    assert.equal(r.ok, false);
  });

  test(`guardia ${mode}: BUILD_STAMP de assets incorrecto falla`, () => {
    const r = runGuard(mode, { ...good, assetsStamp: '19990101-0000' });
    assert.equal(r.ok, false);
    assert.match(r.out, /BUILD_STAMP/);
  });

  test(`guardia ${mode}: version de assets sin transformar falla`, () => {
    const r = runGuard(mode, { ...good, assetsName: '1.1.6', assetsCode: '10106' });
    // En normal los assets sin transformar SON los correctos; en
    // beta/pruebas deben fallar porque la transformacion no aplico.
    assert.equal(r.ok, mode === 'normal');
  });
}
