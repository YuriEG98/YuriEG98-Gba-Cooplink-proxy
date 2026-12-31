// Arranque de sesión abierta atascado (Yuri, 2026-12-19, sello 2127):
// sesión de 2 pero frame 22 (= retraso inicial), espera de botones
// 7094 ms, retraso subiendo 26->30->34, resync por espera en bucle,
// cable jugador 1 multijugador y jugador 2 GPIO, transferencias 0.
// Causa: quien entra arranca la sesión ampliada y el coordinador
// sigue en la anterior hasta el ack; los botones de la sesión nueva
// se tiraban por sessionId distinto, y al montar la foto el reset
// posterior borraba los botones recibidos mientras se creaban las
// consolas. Además el retraso se adaptaba y se resincronizaba antes
// de que la sesión ejecutara ni un frame de verdad.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockstepSession } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');
const emulator = readFileSync(join(root, 'public/emulator.mjs'), 'utf8');

test('lockstep: la sesión arranca si los botones del compañero no se tiran', () => {
  // Réplica del diagnóstico: delay 22, frame 22 esperando al jugador 1.
  const yuri = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 22 });
  yuri.resetToFrame(0);
  const jose = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 22 });
  jose.resetToFrame(0);
  // José aún en la sesión anterior: sus botones de la nueva llegan
  // tarde, cuando Yuri ya ejecutó los 22 frames cebados.
  for (let f = 0; f < 22; f += 1) assert.ok(yuri.nextFrame(), `frame cebado ${f}`);
  assert.equal(yuri.frame, 22);
  assert.equal(yuri.canAdvance(), false, 'sin botones de José se espera (el fallo)');
  assert.deepEqual(yuri.missingPlayers(), [0]);
  // Al cambiar José a la sesión nueva muestrea y manda: se desbloquea.
  const msg = jose.sampleLocalInput(0);
  assert.equal(msg.frame, 22);
  yuri.applyInputMessage(msg);
  assert.equal(yuri.canAdvance(), true, 'con el botón de José la sesión arranca');
  assert.ok(yuri.nextFrame());
});

test('app: botones de otra sesión se guardan; entrada solo por commit', () => {
  assert.ok(app.includes('pendingCoopInputs'), 'buffer de botones pendientes');
  assert.ok(app.includes('bufferPendingCoopInput(message)'),
    'sessionId distinto ya no tira los botones');
  assert.ok(app.includes('applyBufferedCoopInputs(coop)'),
    'al entrar en la sesión se aplican los guardados');
  assert.ok(app.includes('holder.bufferedMessages.push(message)'),
    'botones de quien entra se guardan hasta el commit, no prueban entrada');
  assert.ok(app.includes("kind: 'open-join-commit-ack'")
    && app.includes('open-join-caught-up'),
    'quien entra confirma sombra al día y commit, no una foto vieja');
});

test('app: reset de la foto antes de montar consolas, sin borrar botones', () => {
  const snapshotBlock = app.slice(app.indexOf('if (snapshot) {'));
  const resetAt = snapshotBlock.indexOf('coop.session.resetToFrame(snapshot.frame || 0,');
  const createAt = snapshotBlock.indexOf('await createCoopEmulators(coop, snapshot.saves, snapshot.states)');
  assert.ok(resetAt >= 0 && createAt > resetAt, 'reset antes de crear emuladores');
});

test('app: sin adaptar retraso ni resync antes de que la sesión corra', () => {
  assert.ok(app.includes('const sessionRunning = (coop.executedFrames || 0) > coop.session.delay'));
  assert.ok(app.includes('activePlayerCount() > 1 && sessionRunning && waitingMs > 1500'),
    'el retraso no sube esperando al compañero que aún cambia de sesión');
  assert.ok(app.includes('if ((sessionRunning || waitingMs > 30000) && !coop.spectator'),
    'sin resync en bucle en el frame inicial');
});

test('emulador: cargar estado reanuncia el modo SIO real (GPIO/multijugador)', () => {
  const loadState = emulator.slice(emulator.indexOf('loadState(input)'));
  assert.ok(loadState.includes('this.announceSioMode()'),
    'tras loadState se anuncia el modo restaurado');
  assert.ok(app.includes('e.announceSioMode()'),
    'resync y cargar estado entre todos reanuncian el modo');
});
