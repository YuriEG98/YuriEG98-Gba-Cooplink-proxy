// Regresión auditoría sello 1057: cableado en app.js/index.html.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('2/3: open-leave al cambiar y entrada sin pausa con intento y ACK tardío', () => {
  assert.match(app, /shouldSendOpenLeaveOnSwitch\(state\.coop, start\)/);
  assert.match(app, /attempt: expansion\.attempt/);
  assert.match(app, /signal\.attempt === pendingOpenExpansion\.attempt/);
  assert.doesNotMatch(app, /8000[^\n]*cancel|expansion[^\n]*> ?8000/);
});

test('4/5: fotos llevan velocidad, trucos, pausa y órdenes arrastradas', () => {
  assert.match(app, /pendingCommands/);
  assert.match(app, /preserveCommands: start\.pendingCommands/);
  assert.match(app, /paused: Boolean\(state\.syncPaused\), pausedBy/);
  assert.match(app, /cheatsByPlayer/);
  assert.match(app, /startPaused: Boolean\(start\.paused\)/);
});

test('6/7/8: destinos activos, retraso adaptable y pendingSpeed propio', () => {
  assert.match(app, /activeCoopTargets\(state\.coop\.playerIds/);
  assert.match(app, /coopDelayTarget\(/);
  assert.match(app, /command\.id === coop\.pendingSpeedCommandId/);
});

test('11: espectador reintenta pedir la foto', () => {
  assert.match(app, /6000, 12000, 20000, 30000/); // espaciado anti rate-limit (1137)
});

test('12: secuencia de pausa global, no por emisor', () => {
  assert.match(app, /lastAppliedSyncPauseSeq/);
  assert.doesNotMatch(app, /lastSyncPauseSeqBy/);
});

test('21: trucos bloqueados como espectador o sin sesión lista', () => {
  assert.match(app, /function cheatChangeBlock\(\)/);
  assert.ok((app.match(/cheatChangeBlock\(\)/g) || []).length >= 4);
});

test('23: no-molestar cubre mensaje rápido y compañero entró', () => {
  assert.match(app, /No molestar cubre también el mensaje rápido/);
  const notify = app.slice(app.indexOf('function notifyPeerJoined'));
  assert.match(notify.slice(0, 400), /doNotDisturb/);
});

test('24/26/27/28: mensajes honestos, nombre simple, guía e importar estado', () => {
  assert.match(app, /bundleContentsText\(/);
  assert.match(app, /cleanGamepadName\(gamepad\.nativeInfo/);
  assert.match(html, /Cómo jugar juntos/);
  assert.match(app, /jugador-\[1-4\]\\\.state/);
});
