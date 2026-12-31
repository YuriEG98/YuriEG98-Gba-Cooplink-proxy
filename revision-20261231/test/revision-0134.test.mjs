// Auditorías completas de app.js y emulador/cable sobre el sello
// 0118, integradas tras publicar la 0134: fallos confirmados que
// faltaban (espectador que no nacía, sesión que nacía esperando,
// soltado que el cable seguía esperando, estado a mitad de
// transferencia sin IRQ, ciclos de más por rodaja...).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LockstepSession, sampleAhead, stepCoopFrameSliced, COOP_FRAME_CYCLES,
} from '../public/coop115.mjs';
import { HeldInput, ACTION_BITS } from '../public/gamepad.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

test('comandos simultáneos se aplican en el mismo orden en todos', () => {
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 0 });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 0 });
  const cmdA = { id: 'a-1', type: 'speed', speed: 2, frame: 0, from: 0 };
  const cmdB = { id: 'b-1', type: 'speed', speed: 4, frame: 0, from: 1 };
  a.scheduleCommand(cmdA); a.scheduleCommand(cmdB);
  b.scheduleCommand(cmdB); b.scheduleCommand(cmdA);
  a.setInput(0, 0, 0); a.setInput(0, 1, 0);
  b.setInput(0, 0, 0); b.setInput(0, 1, 0);
  assert.deepEqual(a.nextFrame().commands.map((c) => c.id), ['a-1', 'b-1']);
  assert.deepEqual(b.nextFrame().commands.map((c) => c.id), ['a-1', 'b-1']);
});

test('huella: veredicto solo con los activos, soltado fuera', () => {
  const s = new LockstepSession({ playerCount: 3, localIndex: 0, delay: 0 });
  assert.equal(s.recordHash(300, 2, 'x').status, 'waiting');
  s.dropPlayer(2);
  assert.equal(s.recordHash(300, 0, 'x').status, 'waiting', 'falta el jugador 2 activo');
  assert.equal(s.recordHash(300, 1, 'x').status, 'in-sync');
});

test('soltado ejecuta a 0 aunque tuviera botones guardados', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 0 });
  s.setInput(0, 0, 1); s.setInput(0, 1, 0x3ff);
  s.dropPlayer(1);
  assert.deepEqual(s.nextFrame().bits, [1, 0]);
});

test('sampleAhead muestrea bits por frame (turbo no va por lotes)', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.primeInitialFrames();
  s.frame = 4;
  const messages = sampleAhead(s, (frame) => (frame % 2 ? ACTION_BITS.a : 0), 1);
  assert.ok(messages.length >= 4);
  assert.ok(messages.some((m) => m.bits & ACTION_BITS.a));
  assert.ok(messages.some((m) => !(m.bits & ACTION_BITS.a)));
});

test('A corta durante una espera entra en el siguiente frame muestreado', () => {
  const input = new HeldInput();
  input.press('a', 'gamepad', 100000);
  input.release('a', 'gamepad', 100050);
  // La A corta sigue enganchada para el siguiente muestreo...
  assert.equal(input.sampledBits(100500) & ACTION_BITS.a, ACTION_BITS.a);
  // ...y se consume: no queda pegada ni resucita segundos después
  // (el pestillo de 5 s metía A fantasma en menús).
  assert.equal(input.sampledBits(100516) & ACTION_BITS.a, 0);
  const otra = new HeldInput();
  otra.press('a', 'gamepad', 100000);
  otra.release('a', 'gamepad', 100050);
  // Sin muestreo el pestillo no caduca por tiempo (auditoría
  // 2026-12-20: caducaba con el pipeline lleno/en pausa y la A se
  // perdía); el primer muestreo real la lleva una sola vez.
  assert.equal(otra.sampledBits(102000) & ACTION_BITS.a, ACTION_BITS.a,
    'el primer muestreo tras la espera lleva la A corta');
  assert.equal(otra.sampledBits(102016) & ACTION_BITS.a, 0,
    'consumida: ninguna A fantasma después');
});

test('rodajas compensan el exceso de ciclos de runLoop', () => {
  const fake = () => ({
    keys: 0, total: 0,
    setKeys(bits) { this.keys = bits; },
    runCycles(cycles) {
      const ran = cycles === 0 ? 0 : cycles + 1000; // se pasa siempre
      this.total += ran;
      return ran;
    },
  });
  const emulators = [fake(), fake()];
  for (let frame = 0; frame < 10; frame += 1) {
    stepCoopFrameSliced(emulators, [0, 0]);
  }
  for (const emulator of emulators) {
    assert.ok(Math.abs(emulator.total - 10 * COOP_FRAME_CYCLES) <= 4096,
      `ciclos por 10 frames: ${emulator.total}`);
  }
});

test('app: espectador nace, parar cancela, rescate al nacer', () => {
  const app = read('public/app.js');
  assert.match(app, /if \(!spectator && localIndexCheck < 0\)/);
  assert.match(app, /discardOpenJoinShadow\(\);\n    discardPendingOpenSnapshot\(\);/);
  assert.match(app, /function applyDrop/);
  assert.match(app, /waitingMs > 30000/);
  assert.match(app, /state\.coop\.ready\) \{/);
  assert.match(app, /foto de entrada incompleta o sin frame común/);
  assert.match(app, /isBlankSave\(liveSave\)/);
});

test('nativo: soltado no bloquea el cable y busy capturado da IRQ', () => {
  const sio = read('native/linklab/online_sio.c');
  assert.match(sio, /OnlineSIOSetActiveMask/);
  assert.match(sio, /GBASIOMultiplayerIsBusy/);
  assert.match(sio, /driver->resultReady = true;\n\t\t_scheduleFinish\(driver, 1\);/);
});
