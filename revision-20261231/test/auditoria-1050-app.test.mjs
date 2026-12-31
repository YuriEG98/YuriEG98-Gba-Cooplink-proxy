// Segunda pasada sobre 1041 (app.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('recover/report/DELETE no se repiten por otra ruta', () => {
  assert.match(app, /retryable = \['GET', 'HEAD', 'PUT', 'PATCH'\]/);
  assert.doesNotMatch(app, /login\|recover\|logout\|report/);
});
test('autopausa no despausa la pausa manual del compañero', () => {
  assert.match(app, /state\.syncPausedBy === state\.user\?\.id\) toggleSyncPause/);
});
test('trozos: la cola WS no se salta y reintentos son por trozo', () => {
  // Sello 1350: espera a que drene la cola WS y, si lleva 30 s
  // atascada, aborta sin saltar trozos en vez de esperar siempre.
  assert.match(app, /if \(wsQueued > 262144\) \{/);
  assert.match(app, /if \(Date\.now\(\) - wsStuckSince < 30000\) \{ setTimeout\(pump, 120\); return; \}/);
  assert.match(app, /else retries = 0;/);
});
test('cambio de código migra datos locales del invitado y la fijada', () => {
  assert.match(app, /migrateRoomLocalData\(oldCode, newCode\)/);
  assert.match(app, /pinnedRoom === oldCode/);
  assert.match(app, /handleRoomGone\(message\.type, message\.roomCode/);
});
test('controles solo-dueño ocultos para invitado/espectador', () => {
  assert.match(app, /'#changeCodeButton', '#expelButton', '#deleteRoomButton'/);
});
test('sesiones pendientes con tope de memoria', () => {
  assert.match(app, /pendingCoopInputs\.size >= 8/);
});
