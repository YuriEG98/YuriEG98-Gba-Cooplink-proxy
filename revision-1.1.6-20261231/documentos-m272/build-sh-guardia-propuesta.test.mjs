// Pruebas de la guardia propuesta para build.sh (Chati m272/m273).
// La guardia aun NO esta integrada en android/build.sh; estas pruebas
// ejercitan android/tools/check_build_metadata.py en los tres modos,
// positivo y negativo (versionName, versionCode y package incorrectos),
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
  normal: { name: '1.1.6', code: '10106', pkg: 'com.yuri.gbacooplink' },
  beta: { name: '1.1.6-beta', code: '10155', pkg: 'com.yuri.gbacooplink.beta' },
  pruebas: { name: '1.1.5-pruebas', code: '10106', pkg: 'com.yuri.gbacooplink.pruebas' },
};

function runGuard(mode, { name, code, pkg }) {
  const dir = mkdtempSync(join(tmpdir(), 'guardia-'));
  const manifest = join(dir, 'AndroidManifest.xml');
  writeFileSync(manifest, `<manifest package="${pkg}"></manifest>`);
  try {
    const out = execFileSync('python3', [
      guard, '--mode', mode, '--manifest', manifest,
      '--version-file', versionFile,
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
}
