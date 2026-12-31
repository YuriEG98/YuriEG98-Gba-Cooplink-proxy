// La copia completa lleva también la configuración (ajustes, mando,
// servidor y trucos) para restaurarla si la firma cambia y toca
// desinstalar y reinstalar. Las copias viejas sin configuración
// siguen importándose igual.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeExportBundle, readExportBundle } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rom = () => new Uint8Array(1024).fill(3);

test('la copia completa guarda y devuelve la configuración', async () => {
  const configuracion = {
    version: 1,
    settings: { theme: 'vino', speed: 2, touchSize: 1.1 },
    gamepadMapping: { v: 2, mapping: { a: [1], b: [0] }, customized: true },
    serverUrl: 'https://gba-cooplink.yuriesgil98.workers.dev',
    cheats: { abc123: [{ name: 'Caramelos', code: '12345678', enabled: true }] },
  };
  const bundle = makeExportBundle({
    gameName: 'Juego.gba', gameBytes: rom(), gameHash: 'abc123',
    saveBytes: new Uint8Array(32768).fill(7),
    states: [], version: '1.1.5', configuracion,
  });
  const back = await readExportBundle(bundle);
  assert.equal(back.manifest.hasConfig, true);
  assert.deepEqual(back.configuracion, configuracion);
  assert.equal(back.saveBytes.length, 32768);
});

test('una copia vieja sin configuración se importa igual', async () => {
  const bundle = makeExportBundle({
    gameName: 'Juego.gba', gameBytes: rom(), gameHash: 'abc123',
    saveBytes: null, states: [], version: '1.1.5',
  });
  const back = await readExportBundle(bundle);
  assert.equal(back.configuracion, null);
  assert.equal(back.gameName, 'Juego.gba');
});

test('la app recoge y aplica la configuración al exportar e importar', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  assert.ok(app.includes('configuracion: collectConfiguracion()'));
  assert.ok(app.includes('applyConfiguracion(bundle.configuracion)'));
  assert.ok(app.includes("gamepad.importMappingRecord(cfg.gamepadMapping)"));
  // Nunca viajan sesión ni contraseña en la copia.
  const collect = app.slice(app.indexOf('function collectConfiguracion'), app.indexOf('function applyConfiguracion'));
  assert.ok(!collect.includes('TOKEN_KEY') && !collect.includes('password'));
});
