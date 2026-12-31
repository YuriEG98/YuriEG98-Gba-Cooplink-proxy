// Yuri y jugador2, sello 2238: los dos jugando en la misma sala,
// entraban al coop del juego y ponía «esperando», arriba sin
// «cable link con José», y el diagnóstico en ese momento decía
// «Cooperativo: sin empezar (nadie ha pulsado Iniciar todavía)».
// Causa raíz: beginCoopSession capturaba su generación, paraba la
// sesión anterior con stopCoop() —que sube coopGeneration— y la
// comprobación siguiente abandonaba la sesión nueva DESPUÉS de
// matar la vieja. Cada uno jugaba solo; al formarse la sesión de
// los dos (foto de ampliación), ambos móviles mataban su sesión
// solitaria y la nueva nunca nacía: pantalla congelada en
// «esperando», sin cable y diagnóstico «sin empezar».
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDiagnostic } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'public/app.js'), 'utf8');

test('sustituir la sesión no invalida la nueva (bug 2238)', () => {
  const begin = app.slice(app.indexOf('async function beginCoopSession'),
    app.indexOf('async function createCoopEmulators'));
  // La sesión vieja se para sin subir la generación de la nueva.
  assert.ok(begin.includes(
    "await stopCoop('sustituida por la sesión nueva', { invalidate: false })"),
    'parar la anterior no invalida la nueva');
  assert.ok(begin.includes(
    "await stopEmulator('sustituida por la sesión nueva', { invalidate: false })"));
  // Y stopCoop solo invalida cuando se le pide (parada de verdad).
  const stop = app.slice(app.indexOf('async function stopCoop'),
    app.indexOf('function onPeerLeftCoop'));
  assert.ok(stop.includes('if (invalidate) coopGeneration += 1;'));
  // Simulación del patrón viejo vs nuevo: con invalidate, la
  // generación capturada muere al parar la vieja; sin él, sobrevive.
  let generation = 0;
  const capturedOld = ++generation;
  generation += 1; // stopCoop() viejo
  assert.notEqual(capturedOld, generation, 'patrón viejo: la nueva se abandonaba');
  const capturedNew = ++generation;
  // stopCoop(..., { invalidate: false }): no toca la generación.
  assert.equal(capturedNew, generation, 'patrón nuevo: la nueva sigue viva');
});

test('la sesión de los dos se forma desde dos solitarias', () => {
  // Entrada sin pausa: la viva no se sustituye por una foto; quien
  // entra adopta su sombra en el commit y el coordinador amplía la
  // misma sesión sin rebobinar.
  assert.ok(app.includes('function adoptOpenJoinShadow'));
  assert.ok(app.includes('function applyOpenJoinCommitToCoop'));
  assert.ok(app.includes('expandForOpenJoin'));
  assert.ok(!app.includes('open-snapshot-go'));
  // Al estar en marcha se anuncia: arriba debe poner cable con el
  // compañero (coopStatusText sale de la sesión, no de la sala).
  assert.ok(app.includes('announceOpenSession(); processPendingOpenJoins();'));
});

test('fallo al montar consolas no deja sesión muerta a medias', () => {
  const begin = app.slice(app.indexOf('async function beginCoopSession'),
    app.indexOf('async function createCoopEmulators'));
  assert.ok(begin.includes('fallo al montar las consolas'));
  assert.ok(begin.includes("await stopCoop('fallo al montar las consolas')"));
});

test('autocuración: sesión caída jugando se reabre sola', () => {
  const pulse = app.slice(app.indexOf('function maybeOpenSessionPulse()'),
    app.indexOf('async function sendOpenJoinSave'));
  assert.ok(pulse.includes('!state.coop && state.emulatorRunning'),
    'emulador en marcha sin sesión = caída, se detecta');
  assert.ok(pulse.includes('startCoopFlow()'), 'se reabre la sesión abierta');
  assert.ok(pulse.includes('atascada abriendo'), 'sesión atascada se rehace');
});

test('diagnóstico dice la verdad: caída jugando y ciclo de vida', () => {
  assert.ok(app.includes('la sesión se cayó jugando'),
    'ya no dice «nadie ha pulsado Iniciar» si se cayó jugando');
  assert.ok(app.includes('coopLife(`sesión parada: ${reason}`)'));
  assert.ok(app.includes('lifecycle: coopLifecycle'));
  const text = buildDiagnostic({
    version: '1.1.5', build: '20261219-2300', roomCode: 'ABC234',
    players: 3, maxPlayers: 4, localIndex: 0,
    coopState: 'sesión abierta en marcha con 2 jugadores (entrada libre)',
    frame: 100, delay: 12,
    lifecycle: ['23:00:01 sesión creada (1 jugador(es))',
      '23:00:20 sesión parada: sustituida por la sesión nueva',
      '23:00:21 sesión en marcha con 2 jugador(es)'],
  });
  assert.ok(text.includes('Sesión (ciclo de vida):'));
  assert.ok(text.includes('sesión en marcha con 2 jugador(es)'));
});
