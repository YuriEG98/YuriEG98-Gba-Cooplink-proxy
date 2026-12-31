// Sello de compilación + anti-caché + mando (2026-12-19): Yuri tenía
// la app «actualizada» pero seguía con el comportamiento anterior al
// republicar la misma 1.1.5, y sospechó del mando EasySMX.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION, BUILD_STAMP } from '../public/version.mjs';
import { buildDiagnostic, selectCoopPlayers } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('sello de compilación existe y sale en diagnóstico y Configuración', () => {
  assert.match(BUILD_STAMP, /^\d{8}-\d{4}$/);
  const diag = buildDiagnostic({ version: APP_VERSION, build: BUILD_STAMP });
  assert.ok(diag.includes(`Compilación: ${BUILD_STAMP}`));
  const app = read('public/app.js');
  assert.ok(app.includes('build: BUILD_STAMP'));
  assert.ok(app.includes('compilación ${BUILD_STAMP}'));
  // Sin sello (build antigua) el diagnóstico lo dice, no lo inventa.
  assert.ok(buildDiagnostic({}).includes('sin sello'));
});

test('caché no tapa republicaciones: sw, WebView y descarga', () => {
  const sw = read('public/sw.js');
  assert.ok(sw.includes(`gba-cooplink-${BUILD_STAMP}`), 'caché SW con sello');
  assert.ok(sw.includes('fromNetwork().catch'), 'código red-primero');
  const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  assert.ok(main.includes('indexHeaders.put("Cache-Control", "no-store")'));
  const worker = read('cloudflare/src/index.js');
  assert.ok(worker.includes(`build: '${BUILD_STAMP}'`));
  assert.ok(worker.includes(`?b=${BUILD_STAMP}`), 'URL descarga con sello');
  assert.ok(worker.includes("'cache-control': 'no-store'"), 'descarga no-store');
});

test('mando: eventos consumidos, Iniciar sin reentrada ni foco', () => {
  const main = read('android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  const dispatch = main.slice(main.indexOf('public boolean dispatchKeyEvent'));
  assert.ok(dispatch.includes('return true;'), 'consume botón de mando mapeado');
  assert.ok(!dispatch.includes('Nunca se consume'), 'ya no pasa al WebView');
  const app = read('public/app.js');
  assert.ok(app.includes('startFlowBusy'), 'guardia de reentrada en Iniciar');
  assert.ok(app.includes('elements.startButton.blur'), 'Iniciar pierde el foco');
  // Controles táctiles ocultos con mando no esconden Iniciar (fuera de
  // #touchControls en el HTML).
  const html = read('public/index.html');
  assert.ok(html.indexOf('id="touchControls"') < html.indexOf('id="startButton"'));
});

test('situación exacta de Yuri: Iniciar arranca solo sin esperar', () => {
  const r = selectCoopPlayers([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', gameHash: '29862991591328edd0', pingMs: 183, online: true, responded: true },
    { id: 'jugador2', name: 'jugador2', version: '', gameHash: '', pingMs: null, online: false, responded: false },
    { id: 'jlsa', name: 'JLSA', version: '1.1.5', gameHash: '8e164b9d72', pingMs: 152, online: true, responded: true },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri']);
});
