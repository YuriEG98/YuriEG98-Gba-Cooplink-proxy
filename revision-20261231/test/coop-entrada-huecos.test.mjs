// Ronda aislada de huecos de la entrada sin pausa (ok de Yuri,
// 2026-12-29). Sin tocar la app que juega, sin desplegar y sin APK.
//
// Huecos de la auditoría de Chati (puente m61-m65):
//  1. 1->2 exacto sin normalizar RCNT/SC: harness nativo separado
//     (test/native/entrada-huecos.c), que también cubre el hueco 3.
//  2. Primera transferencia del cable DESPUÉS del commit con el
//     jugador nuevo dentro, en 1->2, 2->3 y 3->4: este archivo, con
//     la ROM sintética de rondas espaciadas
//     (test/fixtures/linktest-postcommit.gba, generada por
//     test/native/gen_rom_postcommit.py). La ROM estricta anterior
//     acababa sus 16 rondas antes de ampliar y no lo demostraba.
//  3. cl_sio_idle() nativo completo con eventos, colas y la carrera
//     comprobar->capturar: mismo harness nativo.
//
// Prioridad de amo: 1->2 sólido primero; 3->4 solo sintético hasta
// que haya participantes reales. Nada de esto prueba Quetzal real,
// NAT entre casas ni el realme: eso es Yuri con José, mismo sello y
// archivo exacto, en casas distintas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import { hashBytes, stepCoopFrameSliced } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const postcommitRom = () =>
  readFileSync(join(root, 'test/fixtures/linktest-postcommit.gba'));
const RTC_EPOCH = 1767225600000;

async function makeHouse(playerCount) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount: Math.max(2, playerCount),
      factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => {
        if (j !== i) o.sioReceive(packet);
      }),
    });
    emulators.push(emulator);
    await emulator.loadRom(postcommitRom(), { name: 'linktest-postcommit.gba' });
    emulator.setRtcFakeEpoch(RTC_EPOCH);
    emulator.reset();
    emulator.setPlayerCount(Math.max(2, playerCount));
    emulator.setLinkUp(playerCount > 1);
  }
  emulators.forEach((e) => e.announceSioMode());
  return emulators;
}

function observableIdle(emulators) {
  return emulators.every((e) => {
    const s = e.getLinkStats();
    return !s.pending && s.queued === 0 && s.dropped === 0;
  });
}

// Amplía una casa viva con la barrera MODE/READY del diseño y
// devuelve las consolas ampliadas. La consola nueva se pre-arranca
// oculta hasta modo multijugador, igual que en la prueba en sombra.
async function expandHouse(live, oldCount) {
  const before = live.map((e) => e.saveState());
  const fresh = await CoopEmulator.create({
    deviceId: oldCount, playerCount: oldCount + 1,
    factory: createCoopLinkModule,
    onSioPacket: (packet) => live.forEach((o) => o.sioReceive(packet)),
  });
  live.forEach((e, i) => {
    e.onSioPacket = (packet) => {
      live.forEach((o, j) => { if (j !== i) o.sioReceive(packet); });
      fresh.sioReceive(packet);
    };
  });
  await fresh.loadRom(postcommitRom(), { name: 'linktest-postcommit.gba' });
  fresh.setRtcFakeEpoch(RTC_EPOCH);
  fresh.reset();
  fresh.setPlayerCount(oldCount + 1);
  fresh.setLinkUp(true);
  for (let s = 0; s < 200 && fresh.getLinkStats().mode !== 2; s += 1) {
    fresh.setKeys(0);
    fresh.runCycles(4096);
  }
  assert.equal(fresh.getLinkStats().mode, 2, 'consola nueva en modo multijugador');
  const expanded = [...live, fresh];
  expanded.forEach((e) => {
    e.setPlayerCount(oldCount + 1);
    e.setSioActiveMask((1 << (oldCount + 1)) - 1);
    e.setLinkUp(true);
  });
  expanded.forEach((e) => e.announceSioMode());
  for (let k = 0; k < 6; k += 1) {
    expanded.forEach((e) => { e.drainIncoming(); e.drainOutgoing(); });
  }
  // La barrera no altera las consolas viejas, salvo en 1->2 los dos
  // bits de presentación ready/SD que deben encenderse al aparecer
  // el compañero (SIOCNT bit 3 en el byte 1320 y RCNT bit 1 en el
  // 1332 del estado serializado). Nada más puede cambiar.
  live.forEach((e, i) => {
    const after = e.saveState();
    const diffs = [];
    for (let b = 0; b < before[i].length; b += 1) {
      if (before[i][b] !== after[b]) diffs.push(b);
    }
    if (oldCount === 1) {
      assert.deepEqual(diffs, [1320, 1332],
        'en 1->2 solo cambian ready (SIOCNT) y SD (RCNT)');
      assert.equal(after[1320] - before[i][1320], 0x08, 'ready se enciende');
      assert.equal(after[1332] - before[i][1332], 0x02, 'SD se enciende, SC ya estaba');
    } else {
      assert.deepEqual(diffs, [], 'la barrera no altera las consolas viejas');
      assert.equal(hashBytes(after), hashBytes(before[i]));
    }
  });
  return expanded;
}

for (const oldCount of [1, 2, 3]) {
  test(`huecos ${oldCount}→${oldCount + 1}: primera transferencia tras el commit con el nuevo dentro`, async () => {
    const live = await makeHouse(oldCount);
    let expanded = null;
    try {
      // La casa viva juega y llega a un reposo observable con rondas
      // aún por delante (la ROM espaciada no se agota antes).
      for (let f = 0; f < 60; f += 1) {
        stepCoopFrameSliced(live, Array(oldCount).fill(0));
        if (oldCount > 1
            && live[0].getLinkStats().transfersFinished >= 1
            && observableIdle(live)) break;
      }
      assert.equal(observableIdle(live), true, 'commit solo en reposo observable');
      if (oldCount > 1) {
        assert.ok(live[0].getLinkStats().transfersFinished >= 1,
          'ya hubo rondas antes de ampliar');
      }

      expanded = await expandHouse(live, oldCount);
      for (const e of expanded) {
        const s = e.getLinkStats();
        assert.equal(s.pending, false);
        assert.equal(s.queued, 0);
        for (let p = 0; p < oldCount + 1; p += 1) {
          if (p !== s.deviceId) {
            assert.equal(s.peerModes[p], 2, `peerModes completo en consola ${s.deviceId}`);
          }
        }
      }
      const finishedBefore = expanded.map((e) => e.getLinkStats().transfersFinished);
      const startedBefore = expanded.map((e) => e.getLinkStats().transfersStarted);

      // Tras el commit el cable tiene que transferir de verdad con
      // el jugador nuevo activo: todas las consolas, incluida la
      // nueva, inician y terminan el mismo número de rondas nuevas.
      for (let f = 0; f < 180; f += 1) {
        stepCoopFrameSliced(expanded, Array(oldCount + 1).fill(0));
      }
      const finishedDelta = expanded.map(
        (e, i) => e.getLinkStats().transfersFinished - finishedBefore[i]);
      const startedDelta = expanded.map(
        (e, i) => e.getLinkStats().transfersStarted - startedBefore[i]);
      assert.ok(finishedDelta[oldCount] >= 3,
        `el jugador nuevo termina rondas tras el commit (${finishedDelta})`);
      assert.ok(finishedDelta.every((d) => d === finishedDelta[0]),
        `todas terminan las mismas rondas nuevas (${finishedDelta})`);
      assert.ok(startedDelta.every((d) => d === startedDelta[0]),
        `todas inician las mismas rondas nuevas (${startedDelta})`);
      assert.equal(observableIdle(expanded), true,
        'sin pendiente ni cola atascada tras las rondas nuevas');
    } finally {
      for (const e of expanded || live) await e.destroy().catch(() => {});
    }
  });
}

// Huecos 1 y 3: harness nativo aislado contra el driver actual.
test('huecos nativos: reposo completo y 1→2 exacto sin normalizar', (t) => {
  const lib = join(root, 'native/linklab/build-mgba/libmgba.a');
  if (!existsSync(lib)) {
    t.skip('libmgba no construida (make -C native/linklab)');
    return;
  }
  try {
    execFileSync('gcc', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('sin gcc para el harness nativo');
    return;
  }
  const out = execFileSync(
    'sh', [join(root, 'test/native/run-entrada-huecos.sh')],
    { cwd: root, encoding: 'utf8', timeout: 120000 },
  );
  assert.match(out, /hueco 3 \(reposo nativo completo\): motivos, eventos, colas y carrera OK/);
  assert.match(out, /hueco 1 \(1->2 exacto\): byte a byte sin normalizar/);
  assert.match(out, /RESULT: PASS/);
});
