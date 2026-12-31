// Regresión auditoría sello 1057: coop puro, mando y actualizaciones.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LockstepSession, planOpenSessionJoin, sessionPlayerIdsValid,
  shouldSendOpenLeaveOnSwitch, activeCoopTargets, coopDelayTarget,
  pacingFrames, rebasePendingCommands, COOP_GUIDE_LINES,
} from '../public/coop115.mjs';
import {
  HeldInput, loadMapping, effectiveMapping, DEFAULT_MAPPING,
} from '../public/gamepad.mjs';
import { checkForUpdate, RENDER_SERVER_BASE } from '../public/session.mjs';

test('1: asiento soltado se reutiliza y un soltado no-miembro no invalida', () => {
  const plan = planOpenSessionJoin({
    playerIds: ['a', 'b', 'c', 'd'], droppedIds: ['c'], joinerId: 'e', maxPlayers: 4,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.playerIds, ['a', 'b', 'e', 'd']);
  assert.equal(sessionPlayerIdsValid(['a', 'x'], ['a', 'b'], ['x']), true);
  assert.equal(sessionPlayerIdsValid(['a', 'x'], ['a', 'b'], []), false);
});

test('2: al cambiar de sesión lista multijugador se manda open-leave', () => {
  const current = { sessionId: 's1', ready: true, playerCount: 2 };
  assert.equal(shouldSendOpenLeaveOnSwitch(current, { sessionId: 's2' }), true);
  assert.equal(shouldSendOpenLeaveOnSwitch(current,
    { sessionId: 's2', supersedes: 's1' }), false);
  assert.equal(shouldSendOpenLeaveOnSwitch(current, { sessionId: 's1' }), false);
  assert.equal(shouldSendOpenLeaveOnSwitch(
    { sessionId: 's1', ready: true, playerCount: 1 }, { sessionId: 's2' }), false);
});

test('6: destinos coop solo activos, nunca el soltado', () => {
  assert.deepEqual(activeCoopTargets(['a', 'b', 'c'], ['c'], 'a'), ['b']);
});

test('7: con directo bueno el retraso objetivo baja del inicial', () => {
  const target = coopDelayTarget({ baseDelay: 12, rtcRtts: [40, 60], activeCount: 3 });
  assert.ok(target < 12, `objetivo ${target}`);
  // Sin directo con todos, manda la base.
  assert.equal(coopDelayTarget({ baseDelay: 12, rtcRtts: [40], activeCount: 3 }), 12);
});

test('8: dos velocidades mismo frame se aplican por orden real de creación', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 1 });
  const first = session.makeCommand('speed', { speed: 2 });
  const second = { ...session.makeCommand('speed', { speed: 4 }), from: 1 };
  second.frame = first.frame;
  second.createdAt = first.createdAt + 5;
  session.scheduleCommand(second); // llega antes el segundo
  session.scheduleCommand(first);
  for (let f = 0; f <= first.frame; f += 1) {
    session.setInput(f, 0, 0); session.setInput(f, 1, 0);
  }
  let commands = [];
  while (session.frame <= first.frame) {
    const step = session.nextFrame();
    if (step?.commands?.length) commands = step.commands;
  }
  assert.deepEqual(commands.map((c) => c.speed), [2, 4]); // gana el último pedido
});

test('4: órdenes pendientes se arrastran en resync, load-state no', () => {
  const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  session.scheduleCommand(session.makeCommand('speed', { speed: 4 }));
  session.scheduleCommand(session.makeCommand('load-state', {}));
  const pending = session.pendingCommands();
  assert.deepEqual(pending.map((c) => c.type), ['speed']);
  const rebased = rebasePendingCommands(pending, session.frame, 5000, 3);
  assert.ok(rebased[0].frame >= 5003);
  const fresh = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 3 });
  fresh.resetToFrame(5000, { preserveCommands: rebased });
  assert.deepEqual(fresh.pendingCommands().map((c) => c.type), ['speed']);
});

test('10: el ritmo conserva la deuda con tope, no la descarta', () => {
  const { frames, accumulator: accumulatorMs } = pacingFrames(0, 1000, 1, 6);
  assert.equal(frames, 6);
  assert.ok(accumulatorMs > 16, `acumulador ${accumulatorMs}`);
  assert.ok(accumulatorMs <= 400);
});

test('9: pulsación larga soltada sin muestreo queda enganchada', () => {
  const held = new HeldInput();
  held.press('a', 'pad', 1000);
  held.release('a', 'pad', 1000 + 5000); // 5 s en pausa/espera
  assert.ok(held.sampledBits() !== 0);
});

test('29: mapa parcial no deja acciones muertas', () => {
  const partial = loadMapping({
    getItem: () => JSON.stringify({ a: [0], b: [1] }),
  });
  for (const [action, buttons] of Object.entries(partial)) {
    assert.ok(buttons.length > 0, action);
  }
});

test('22: remapeo raw respeta índices capturados y no mata acciones', () => {
  const custom = structuredClone(DEFAULT_MAPPING);
  custom.a = [2]; custom.l = [5];
  const pad = { id: 'Pro Controller', mapping: '', buttons: [] };
  const effective = effectiveMapping(pad, custom);
  assert.deepEqual(effective.a, [2]);
  assert.deepEqual(effective.l, [5]);
  for (const [action, buttons] of Object.entries(effective)) {
    assert.ok(buttons.length > 0, action);
  }
});

test('27: guía coop sin «listo» y con misma compilación', () => {
  const text = COOP_GUIDE_LINES.join('\n');
  assert.match(text, /«listo» no hace falta/);
  assert.match(text, /compilación|versión/i);
});

test('19: checkForUpdate no despierta Render US y la descarga va por la ruta que anunció (O1 1234)', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        version: '9.9.9', build: '20990101-0000',
        downloadUrl: `${RENDER_SERVER_BASE}/descargas/app.apk`,
      }),
    };
  };
  const result = await checkForUpdate({
    fetchFn, currentVersion: '1.1.5', currentBuild: '20261220-1057',
    preferred: 'https://yurieg98-gba-cooplink-proxy-1.onrender.com',
    staggerMs: 1, timeoutMs: 2000,
  });
  assert.ok(result);
  assert.ok(!calls.some((url) => url.startsWith(RENDER_SERVER_BASE)),
    `llamadas: ${calls.join(', ')}`);
  // O1 1234: anunció Render Europa (la preferida que responde), así
  // que la descarga va por esa ruta y no por workers.dev, que puede
  // ser justo la bloqueada en esta red. La principal queda de respaldo.
  assert.ok(String(result.downloadUrl).startsWith(
    'https://yurieg98-gba-cooplink-proxy-1.onrender.com/'),
    result.downloadUrl);
  assert.ok(String(result.downloadFallbackUrl).startsWith(
    'https://gba-cooplink.yuriesgil98.workers.dev/'),
    result.downloadFallbackUrl);
});
