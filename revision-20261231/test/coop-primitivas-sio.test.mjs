// Fase técnica acotada de primitivas SIO reales (ok de Yuri y
// dictamen de Chati, 2026-12-29): SC sin READY, cl_sio_idle real
// exportado por WASM y captura atómica con cola JS congelada.
// No integra el flujo completo de entrada sin pausa en app.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import {
  CoopEmulator, SIO_IDLE_REASONS, captureAllStatesIfSioIdle,
} from '../public/emulator.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));
const RTC_EPOCH = 1767225600000;

async function makeSolo(deviceId = 0, playerCount = 2) {
  const emulator = await CoopEmulator.create({
    deviceId,
    playerCount,
    factory: createCoopLinkModule,
    onSioPacket: () => {},
  });
  await emulator.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  emulator.setRtcFakeEpoch(RTC_EPOCH);
  emulator.reset();
  emulator.setPlayerCount(playerCount);
  emulator.setLinkUp(false);
  return emulator;
}

function modePacket(sender = 1) {
  const packet = new Uint8Array(20);
  packet[0] = 0x43; // C
  packet[1] = 0x4c; // L
  packet[2] = 2;
  packet[3] = 1; // MODE
  packet[8] = 2; // GBA_SIO_MULTI
  packet[10] = sender;
  return packet;
}

test('primitivas: 1→2 byte a byte sin READY y continuación de 300 frames', async () => {
  const live = await makeSolo(0, 2);
  const shadow = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) live.stepFrame({ silent: true });
    assert.equal(live.sioIdleReasons(), 0, 'solitario en multijugador está en reposo');
    const capture = live.captureStateIfSioIdle();
    assert.equal(capture.ok, true);
    assert.equal(capture.state[1332], 1, 'RCNT/SC en alto en la viva sin READY');

    shadow.loadState(capture.state);
    assert.deepEqual(shadow.saveState(), capture.state,
      'la sombra cargada es byte a byte igual sin normalizar');

    for (let f = 0; f < 300; f += 1) {
      live.stepFrame({ silent: true });
      shadow.stepFrame({ silent: true });
      if ((f + 1) % 60 === 0) {
        assert.deepEqual(shadow.saveState(), live.saveState(),
          `igualita a los ${f + 1} frames`);
      }
    }
  } finally {
    await live.destroy().catch(() => {});
    await shadow.destroy().catch(() => {});
  }
});

for (let deviceId = 0; deviceId < 4; deviceId += 1) {
  test(`primitivas: cargar foto conserva SC en el asiento ${deviceId + 1}`, async () => {
    const playerCount = Math.max(2, deviceId + 1);
    const live = await makeSolo(deviceId, playerCount);
    const shadow = await makeSolo(deviceId, playerCount);
    try {
      for (let f = 0; f < 30; f += 1) live.stepFrame({ silent: true });
      const state = live.saveState();
      shadow.loadState(state);
      assert.deepEqual(shadow.saveState(), state);
    } finally {
      await live.destroy().catch(() => {});
      await shadow.destroy().catch(() => {});
    }
  });
}

test('primitivas: cl_sio_idle cubre colas JS/shim y overflow pegajoso', async () => {
  const emulator = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) emulator.stepFrame({ silent: true });
    emulator.drainOutgoing();
    assert.equal(emulator.sioIdleReasons(), 0);

    emulator.sioReceive(modePacket());
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.HOST_INCOMING,
      'entrante JS sin drenar bloquea');
    emulator.drainIncoming();
    assert.equal(emulator.sioIdleReasons(), 0);

    emulator.announceSioMode();
    // announceSioMode drena la saliente; se genera otra sin drenar
    // llamando directamente al exporte real del shim.
    emulator.call('cl_sio_announce_mode');
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.SHIM_OUTGOING,
      'saliente del shim sin drenar bloquea');
    const blocked = emulator.captureStateIfSioIdle();
    assert.equal(blocked.ok, false);
    assert.ok(blocked.reasons & SIO_IDLE_REASONS.SHIM_OUTGOING);
    emulator.drainOutgoing();
    assert.equal(emulator.captureStateIfSioIdle().ok, true);

    for (let i = 0; i < 300; i += 1) emulator.call('cl_sio_announce_mode');
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.OVERFLOW,
      'overflow saliente bloquea');
    emulator.drainOutgoing();
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.OVERFLOW,
      'overflow es pegajoso aunque la cola se vacíe');
    emulator.clearSioOverflow();
    assert.equal(emulator.sioIdleReasons(), 0);

    for (let i = 0; i < 8193; i += 1) emulator.sioReceive(modePacket());
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.OVERFLOW,
      'overflow entrante JS bloquea, no se descarta en silencio');
    assert.equal(emulator.captureStateIfSioIdle().ok, false);
    emulator.clearSioOverflow();
    emulator.incoming.length = 0;
    assert.equal(emulator.sioIdleReasons(), 0);
  } finally {
    await emulator.destroy().catch(() => {});
  }
});

test('primitivas: captura atómica retiene el paquete y lo entrega una vez', async () => {
  const emulator = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) emulator.stepFrame({ silent: true });
    emulator.drainOutgoing();
    const receivedBefore = emulator.getLinkStats().packetsReceived;

    emulator.freezeSioIncoming();
    emulator.sioReceive(modePacket());
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore,
      'congelado no se procesa entre comprobar y capturar');
    assert.equal(emulator.sioIdleReasons(), 0,
      'el paquete retenido no bloquea la captura');
    const capture = emulator.captureStateIfSioIdle();
    assert.equal(capture.ok, true);
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore,
      'la foto se hizo antes de entregar el paquete retenido');
    emulator.unfreezeSioIncoming();

    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1,
      'tras capturar se entrega en orden');
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1,
      'sin duplicados');
  } finally {
    await emulator.destroy().catch(() => {});
  }
});

test('primitivas: paquete previo al freeze bloquea la foto (HOST_INCOMING)', async () => {
  const emulator = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) emulator.stepFrame({ silent: true });
    emulator.drainOutgoing();
    const receivedBefore = emulator.getLinkStats().packetsReceived;

    // Paquete ya en cola ANTES de congelar: no está aplicado al core,
    // la captura debe rechazarlo, no taparlo como retenido.
    emulator.sioReceive(modePacket());
    emulator.freezeSioIncoming();
    assert.ok(emulator.sioIdleReasons() & SIO_IDLE_REASONS.HOST_INCOMING,
      'la cola previa sigue bloqueando con el freeze puesto');
    const rejected = emulator.captureStateIfSioIdle();
    assert.equal(rejected.ok, false);
    assert.ok(rejected.reasons & SIO_IDLE_REASONS.HOST_INCOMING);
    assert.equal(rejected.state, null);
    emulator.unfreezeSioIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore,
      'el paquete previo no se perdió ni se aplicó a escondidas');

    // Sin freeze previo tampoco: capturar con cola pendiente rechaza.
    assert.equal(emulator.captureStateIfSioIdle().ok, false);

    // Vaciar la cola y repetir: ahora el paquete llega DURANTE el
    // freeze, la captura vale y se entrega exactamente una vez.
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1);
    emulator.freezeSioIncoming();
    emulator.sioReceive(modePacket());
    assert.equal(emulator.sioIdleReasons(), 0,
      'el retenido durante el freeze no bloquea');
    const capture = emulator.captureStateIfSioIdle();
    assert.equal(capture.ok, true);
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1,
      'la foto se hizo antes de entregar el retenido');
    emulator.unfreezeSioIncoming();
    emulator.drainIncoming();
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 2,
      'entregado una sola vez tras descongelar');
  } finally {
    await emulator.destroy().catch(() => {});
  }
});

test('primitivas: coordinador multiconsola captura todas o ninguna', async () => {
  const a = await makeSolo(0, 2);
  const b = await makeSolo(1, 2);
  try {
    for (let f = 0; f < 30; f += 1) {
      a.stepFrame({ silent: true });
      b.stepFrame({ silent: true });
    }
    a.drainOutgoing();
    b.drainOutgoing();

    const ok = captureAllStatesIfSioIdle([a, b]);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.reasons, [0, 0]);
    assert.equal(ok.states.length, 2);
    assert.ok(ok.states.every((state) => state instanceof Uint8Array && state.length > 0));
    assert.equal(a.sioIncomingFrozen, false, 'liberada tras capturar');
    assert.equal(b.sioIncomingFrozen, false, 'liberada tras capturar');

    // Una consola con paquete previo sin aplicar: aborta sin
    // capturar ninguna y deja todas descongeladas.
    b.sioReceive(modePacket(0));
    const aborted = captureAllStatesIfSioIdle([a, b]);
    assert.equal(aborted.ok, false);
    assert.equal(aborted.states, null, 'ninguna foto se entrega si una falla');
    assert.equal(aborted.reasons[0], 0);
    assert.ok(aborted.reasons[1] & SIO_IDLE_REASONS.HOST_INCOMING);
    assert.equal(a.sioIncomingFrozen, false);
    assert.equal(b.sioIncomingFrozen, false);
    assert.equal(b.incoming.length, 1, 'el paquete previo sigue en cola');
    b.drainIncoming();
    assert.equal(captureAllStatesIfSioIdle([a, b]).ok, true,
      'tras drenar, la captura conjunta vuelve a valer');
  } finally {
    await a.destroy().catch(() => {});
    await b.destroy().catch(() => {});
  }
});

test('primitivas: coordinador congela/comprueba todas antes de capturar', () => {
  const events = [];
  const fake = (name, reasons, capture) => ({
    freezeSioIncoming: () => events.push(`freeze:${name}`),
    sioIdleReasons: () => { events.push(`check:${name}`); return reasons; },
    captureStateIfSioIdle: () => { events.push(`capture:${name}`); return capture; },
    unfreezeSioIncoming: () => events.push(`unfreeze:${name}`),
  });

  // Falla la segunda en la comprobación: no se captura ninguna y la
  // liberación es en orden inverso estable.
  const failed = captureAllStatesIfSioIdle([
    fake('a', 0, { ok: true, reasons: 0, state: new Uint8Array(1) }),
    fake('b', SIO_IDLE_REASONS.HOST_INCOMING, { ok: true, reasons: 0, state: new Uint8Array(1) }),
    fake('c', 0, { ok: true, reasons: 0, state: new Uint8Array(1) }),
  ]);
  assert.equal(failed.ok, false);
  assert.equal(failed.states, null);
  assert.deepEqual(events, [
    'freeze:a', 'freeze:b', 'freeze:c',
    'check:a', 'check:b', 'check:c',
    'unfreeze:c', 'unfreeze:b', 'unfreeze:a',
  ]);

  // Si una captura lanza, el finally libera todas igual.
  events.length = 0;
  const throwing = fake('b', 0, null);
  throwing.captureStateIfSioIdle = () => { throw new Error('boom'); };
  assert.throws(() => captureAllStatesIfSioIdle([
    fake('a', 0, { ok: true, reasons: 0, state: new Uint8Array(1) }),
    throwing,
  ]), /boom/);
  assert.deepEqual(events.slice(-2), ['unfreeze:b', 'unfreeze:a']);
});

test('primitivas: alloc() lanzando no deja la cola congelada ni pierde paquetes', async () => {
  const emulator = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) emulator.stepFrame({ silent: true });
    emulator.drainOutgoing();
    const receivedBefore = emulator.getLinkStats().packetsReceived;
    const realAlloc = emulator.alloc.bind(emulator);
    emulator.alloc = () => { throw new Error('Sin memoria en el núcleo del emulador.'); };

    // Paquete ya en cola y alloc lanzando: error propagado, cola
    // descongelada y paquete conservado, sin aplicarse a escondidas.
    emulator.sioReceive(modePacket());
    assert.throws(() => emulator.captureStateIfSioIdle(), /Sin memoria/);
    assert.equal(emulator.sioIncomingFrozen, false,
      'la cola no queda congelada si alloc lanza');
    assert.equal(emulator.incoming.length, 1, 'el paquete sigue en cola');
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore);
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1,
      'tras el fallo el paquete se entrega una vez');

    // Freeze externo con paquete retenido y alloc lanzando dentro:
    // la captura suelta solo su nivel y el retenido no se pierde.
    emulator.freezeSioIncoming();
    emulator.sioReceive(modePacket());
    assert.throws(() => emulator.captureStateIfSioIdle(), /Sin memoria/);
    assert.equal(emulator.sioCaptureFreezeDepth, 1,
      'solo queda el freeze externo, no uno permanente de la captura');
    assert.equal(emulator.incoming.length, 1, 'el retenido sigue en cola');
    emulator.unfreezeSioIncoming();
    assert.equal(emulator.sioIncomingFrozen, false);
    emulator.drainIncoming();
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 2,
      'retenido entregado una sola vez tras descongelar');

    // Con alloc restaurado la captura vuelve a funcionar.
    emulator.alloc = realAlloc;
    assert.equal(emulator.captureStateIfSioIdle().ok, true);
    assert.equal(emulator.sioIncomingFrozen, false);
  } finally {
    await emulator.destroy().catch(() => {});
  }
});

test('primitivas: free() lanzando no deja la cola congelada ni pierde paquetes', async () => {
  const emulator = await makeSolo(0, 2);
  try {
    for (let f = 0; f < 30; f += 1) emulator.stepFrame({ silent: true });
    emulator.drainOutgoing();
    const receivedBefore = emulator.getLinkStats().packetsReceived;
    const realFree = emulator.free.bind(emulator);
    emulator.free = () => { throw new Error('Fallo al liberar memoria del núcleo.'); };

    // Sin freeze externo: el error de free() se propaga, pero la
    // captura suelta su freeze y el paquete en cola se conserva.
    emulator.sioReceive(modePacket());
    assert.throws(() => emulator.captureStateIfSioIdle(), /liberar memoria/);
    assert.equal(emulator.sioIncomingFrozen, false,
      'la cola no queda congelada si free lanza');
    assert.equal(emulator.incoming.length, 1, 'el paquete sigue en cola');
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 1,
      'tras el fallo el paquete se entrega una vez');

    // Freeze externo con paquete retenido y free() lanzando dentro:
    // solo se suelta el nivel de la captura, el externo queda exacto.
    emulator.freezeSioIncoming();
    emulator.sioReceive(modePacket());
    assert.throws(() => emulator.captureStateIfSioIdle(), /liberar memoria/);
    assert.equal(emulator.sioCaptureFreezeDepth, 1,
      'solo queda el freeze externo, no uno permanente de la captura');
    assert.equal(emulator.incoming.length, 1, 'el retenido sigue en cola');
    emulator.unfreezeSioIncoming();
    assert.equal(emulator.sioIncomingFrozen, false);
    emulator.drainIncoming();
    emulator.drainIncoming();
    assert.equal(emulator.getLinkStats().packetsReceived, receivedBefore + 2,
      'retenido entregado una sola vez tras descongelar');

    // Con free restaurado la captura vuelve a funcionar.
    emulator.free = realFree;
    assert.equal(emulator.captureStateIfSioIdle().ok, true);
    assert.equal(emulator.sioIncomingFrozen, false);
  } finally {
    await emulator.destroy().catch(() => {});
  }
});
