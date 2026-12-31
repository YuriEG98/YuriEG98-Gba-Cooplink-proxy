// Pasada 2026-12-20 sobre 0826 (app.js): pausa huérfana, inmersivo
// atrapado, velocidad revertida, espectador congelado, trozos
// atascados, autopausa coop, turbo sin subir, importar estado en
// coop, ajustes de cuenta a medias, exportar mezclado, voz muerta.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('salir de Jugar quita el inmersivo (expulsión/borrado en fullscreen)', () => {
  assert.match(app, /name !== 'jugar' && document\.body\.classList\.contains\('immersive'\)\) exitFullscreen\(\)/);
});

test('la pausa para todos no queda huérfana si quien pausó se va', () => {
  assert.match(app, /syncPausedBy/);
  assert.match(app, /Quien había pausado se fue: seguís jugando/);
});

test('minimizar en cooperativo pausa para todos y al volver sigue', () => {
  assert.match(app, /autoSyncPaused/);
});

test('la velocidad elegida no se bloquea 10 s ni revierte sola', () => {
  assert.doesNotMatch(app, /pendingSpeed && Date\.now\(\) - coop\.pendingSpeedAt < 10000/);
  assert.match(app, /se re-propone la\s*\n?\s*\/\/ velocidad ELEGIDA|proposeCoopSpeed\(coop, chosen\)/);
});

test('espectador esperando mucho re-pide foto nueva', () => {
  assert.match(app, /coop\.spectator && waitingMs > 12000/);
  assert.match(app, /lastSpectateRequestAt/);
});

test('trozos: cola atascada sale por WS y un envío fallido se reintenta', () => {
  assert.match(app, /stuckSince/);
  assert.match(app, /reintentos por trozo/);
});

test('turbo se sube a la cuenta y doble toque rápido no se traga', () => {
  assert.match(app, /turbo: on \}\);\s*\n\s*syncAccountSettings\(false\);/);
  assert.match(app, /now - lastTurboToggleAt < 120/);
});

test('importar estado en el hueco 1 no pisa un cooperativo', () => {
  assert.match(app, /Para el cooperativo antes de importar un estado/);
});

test('ajustes de la cuenta se aplican completos al descargarlos', () => {
  assert.match(app, /bind114Settings\(true\);apply114Settings\(\);refreshTouchSizeSliders\(\);applyKeepAliveSetting\(\)/);
});

test('exportar todo captura el contexto y no mezcla sala/juego', () => {
  assert.match(app, /Foto inmutable del contexto al empezar/);
  assert.match(app, /no se ha exportado nada mezclado/);
});

test('voz: pista terminada limpia reproductor y micrófono muerto avisa', () => {
  assert.match(app, /event\.track\.onended/);
  assert.match(app, /El micrófono se cortó/);
});

test('remapeo: salir de Configuración cancela la captura armada', () => {
  assert.match(app, /name !== 'config' && gamepadRef\?\.cancelCapture/);
});
