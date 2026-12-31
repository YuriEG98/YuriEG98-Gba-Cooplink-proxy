// Sesión sin conexión (Yuri, 2026-12-19): su Wi-Fi no llegaba al
// servidor (timeout de 10 s) y al entrar tenía la sesión cerrada.
// Regla: un fallo de red NUNCA cierra la sesión; se mantiene
// guardada, se avisa en simple y se reintenta solo con espera
// creciente. Solo un 401 real (token no vale) pide login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OFFLINE_RETRY_MESSAGE, classifySessionError, isNetworkError,
  sessionRetryDelayMs,
} from '../public/session.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('solo el 401 real cierra la sesión; la red nunca', () => {
  assert.equal(classifySessionError({ status: 401 }), 'invalid-token');
  // fetch rechazado, puente nativo (502 + network) y Cloudflare sin
  // llegar al Worker: todo eso es red, la sesión se mantiene.
  for (const error of [
    { status: 0, network: true },
    { status: 502, network: true },
    { status: 502 },
    { status: 503 },
    { status: 504 },
    { status: 500 },
    { status: 502, data: { network: true } },
  ]) {
    assert.equal(classifySessionError(error), 'offline', JSON.stringify(error));
  }
  assert.equal(classifySessionError({ status: 403 }), 'other');
  assert.equal(classifySessionError({ status: 404 }), 'other');
  assert.equal(isNetworkError({ status: 401 }), false);
  assert.equal(isNetworkError(null), false);
});

test('reintento con espera creciente y tope', () => {
  assert.equal(sessionRetryDelayMs(0), 3_000);
  assert.equal(sessionRetryDelayMs(1), 6_000);
  assert.equal(sessionRetryDelayMs(2), 12_000);
  assert.equal(sessionRetryDelayMs(3), 24_000);
  assert.equal(sessionRetryDelayMs(4), 48_000);
  assert.equal(sessionRetryDelayMs(5), 60_000);
  assert.equal(sessionRetryDelayMs(20), 60_000);
  assert.equal(sessionRetryDelayMs(-1), 3_000);
});

test('aviso en simple, como se pidió', () => {
  assert.match(OFFLINE_RETRY_MESSAGE, /Sin conexión con el servidor, reintentando/);
  assert.match(OFFLINE_RETRY_MESSAGE, /sesión sigue guardada/);
});

test('loadMe reintenta solo y no limpia la sesión sin conexión', () => {
  const app = read('../public/app.js');
  assert.match(app, /scheduleSessionRetry\(preferredView\)/);
  assert.match(app, /sessionRetryDelayMs\(sessionRetryAttempt\)/);
  assert.match(app, /classifySessionError\(error\) === 'invalid-token'/);
  assert.match(app, /setMessage\(OFFLINE_RETRY_MESSAGE\)/);
  // Al volver la red se reintenta ya; al cerrar sesión se cancela.
  assert.match(app, /addEventListener\('online'/);
  assert.match(app, /function clearSavedSession\(\) \{\s*cancelSessionRetry\(\);/);
  // La sesión solo se limpia en 401/recuperación/logout, vía
  // clearSavedSession (localStorage + respaldo nativo).
  const clears = app.match(/clearSavedSession\(\);/g) || [];
  assert.equal(clears.length, 3);
});

test('respaldo nativo de la sesión en Android', () => {
  const app = read('../public/app.js');
  const java = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  assert.match(app, /getSessionBackup/);
  assert.match(app, /setSessionBackup/);
  assert.match(java, /PREF_SESSION_BACKUP/);
  assert.match(java, /public String getSessionBackup\(\)/);
  assert.match(java, /public void setSessionBackup\(String value\)/);
});

test('el puente nativo marca red sin detalle técnico', () => {
  const java = read('../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java');
  assert.match(java, /\\"network\\":true/);
  assert.doesNotMatch(java, /No se pudo contactar con el servidor/);
  assert.doesNotMatch(java, /SocketTimeout|Detalle: /);
  const inject = read('../android/app/src/main/assets/inject.js');
  assert.match(inject, /network: true/);
  // Y la web traduce el 502 de red a mensaje simple.
  const app = read('../public/app.js');
  assert.match(app, /error\.network = network/);
  assert.match(app, /'Sin conexión con el servidor\.'/);
});
