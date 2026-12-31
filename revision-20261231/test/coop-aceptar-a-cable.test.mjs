// «Pulsa el botón A para empezar», se oye la A y no avanza
// (Yuri, 2026-12-20, sello 0020, vídeo): se detectan y el cable
// transfiere, pero el handshake dentro del juego no pasa de ahí.
//
// Dos pérdidas reales en el driver SIO, con entrada escalonada al
// COOP del juego (uno entra antes que el otro, lo normal):
// 1) El padre (jugador 1) ya está en el COOP y empieza una
//    transferencia; el hijo aún no está en modo multijugador (sigue
//    cargando su partida / en el mundo). El driver del hijo TIRABA
//    el START. El padre quedaba con el bit busy puesto para siempre:
//    mGBA solo arranca transferencia en el flanco de busy, así que
//    aunque el hijo entrara después al COOP, nadie reenviaba nada y
//    la A no hacía avanzar el handshake. Alternaba «esperando
//    jugador 2» entre uno y otro al salir y volver a entrar.
// 2) Al hijo, el RESULT le programaba la finalización una duración
//    de transferencia ENTERA después de recibirlo, cuando el padre
//    ya había terminado en su tiempo de hardware. Si llegaba la
//    siguiente transferencia antes, la finalización anterior se
//    desprogramaba y se perdía: el juego del hijo nunca veía ese
//    dato (p. ej. el «empieza» del jugador 1 al pulsar A).
//
// Arreglo mínimo en el driver, sin tocar lo que funciona: el hijo
// recuerda el START si aún no está en multijugador y responde en
// cuanto entra en ese modo; y al recibir el RESULT termina ya
// (el tiempo de hardware ya lo esperó el padre), alineado con él.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import { stepCoopFrameSliced } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const strictRom = () => readFileSync(join(root, 'native/linklab/linktest-strict.gba'));

// Paquete del driver: 'CL', versión 2, tipo, seq u32, data0, data1,
// resultado[4]. Tipos: 1=MODE, 2=START, 3=DATA, 4=RESULT.
function packet(type, seq, data0 = 0, data1 = 0, result = [0, 0, 0xffff, 0xffff]) {
  const p = new Uint8Array(20);
  p[0] = 0x43; p[1] = 0x4c; p[2] = 2; p[3] = type;
  p[4] = seq & 0xff; p[5] = (seq >> 8) & 0xff;
  p[8] = data0 & 0xff; p[9] = (data0 >> 8) & 0xff;
  p[10] = data1 & 0xff; p[11] = (data1 >> 8) & 0xff;
  result.forEach((v, i) => { p[12 + i * 2] = v & 0xff; p[13 + i * 2] = (v >> 8) & 0xff; });
  return p;
}

async function childEmulator(sent) {
  const e = await CoopEmulator.create({
    deviceId: 1, playerCount: 2, factory: createCoopLinkModule, volume: 0,
    onSioPacket: (p) => sent.push(Uint8Array.from(p)),
  });
  await e.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  e.reset();
  e.setPlayerCount(2);
  e.setLinkUp(true);
  return e;
}

test('START que llega antes de entrar en multijugador no se tira', async () => {
  const sent = [];
  const child = await childEmulator(sent);
  try {
    // El padre ya está en el COOP y empieza; el hijo aún no ha
    // corrido ni un ciclo (su juego no está en multijugador).
    assert.notEqual(child.getLinkStats().mode, 2, 'el hijo aún no está en multijugador');
    child.sioReceive(packet(2, 7, 0x1200, 0x83));
    // Ahora el hijo entra en el juego: su ROM pone modo
    // multijugador. Debe responder DATA al START guardado, sin que
    // el padre tenga que reenviar nada (su busy sigue puesto).
    for (let f = 0; f < 30; f += 1) { child.setKeys(0); child.runCycles(280896); }
    const data = sent.filter((p) => p[3] === 3);
    assert.ok(data.length >= 1, 'el hijo responde DATA al entrar en multijugador');
    assert.equal(data[0][4] | (data[0][5] << 8), 7, 'responde a la secuencia guardada');
    assert.equal(data[0][10] | (data[0][11] << 8), 1, 'se identifica como jugador 2');
  } finally {
    await child.destroy();
  }
});

test('el hijo termina la transferencia al recibir el RESULT, sin perderla', async () => {
  const sent = [];
  const child = await childEmulator(sent);
  try {
    // Llevar al hijo a modo multijugador (su ROM lo pone al arrancar
    // y espera el ready del padre, que anunciamos a mano).
    child.sioReceive(packet(1, 0, 2, 0)); // MODE multijugador del padre
    for (let f = 0; f < 10; f += 1) { child.setKeys(0); child.runCycles(280896); }
    assert.equal(child.getLinkStats().mode, 2);
    const finishedBefore = child.getLinkStats().transfersFinished;
    child.sioReceive(packet(2, 9, 0x1200, 0x83)); // START del padre
    // La respuesta DATA va diferida ~una duración de transferencia
    // para no muestrear un SIOMLT_SEND viejo (sello 0043): hay que
    // dejar correr al hijo ese tiempo antes de verla.
    child.setKeys(0); child.runCycles(20000);
    assert.ok(sent.some((p) => p[3] === 3), 'DATA de respuesta');
    child.sioReceive(packet(4, 9, 0x1200, 2, [0x1200, 0x5600, 0xffff, 0xffff])); // RESULT
    // Solo unos pocos ciclos: el tiempo de hardware ya lo esperó el
    // padre; si el hijo espera otra duración entera, la siguiente
    // transferencia desprograma esta finalización y se pierde.
    child.setKeys(0); child.runCycles(4096);
    assert.equal(child.getLinkStats().transfersFinished, finishedBefore + 1,
      'la transferencia termina al recibir el RESULT');
  } finally {
    await child.destroy();
  }
});

test('dos móviles con entrada escalonada al COOP completan el cable', async () => {
  // Anfitrión con foto ya en el COOP + invitado fresco que tarda en
  // entrar: el flujo real de Yuri/José con la 0020.
  const hostSolo = await CoopEmulator.create({
    deviceId: 0, playerCount: 2, factory: createCoopLinkModule, volume: 0,
  });
  await hostSolo.loadRom(strictRom(), { name: 'linktest-strict.gba' });
  hostSolo.reset();
  hostSolo.setPlayerCount(2);
  hostSolo.setLinkUp(false);
  for (let f = 0; f < 120; f += 1) { hostSolo.setKeys(0); hostSolo.runCycles(280896); }
  const hostState = hostSolo.saveState();
  const hostSave = hostSolo.getSave();
  await hostSolo.destroy();

  const phones = [];
  for (let phone = 0; phone < 2; phone += 1) {
    const emus = [];
    for (let i = 0; i < 2; i += 1) {
      const e = await CoopEmulator.create({
        deviceId: i, playerCount: 2, factory: createCoopLinkModule, volume: 0,
        onSioPacket: (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); }),
      });
      emus.push(e);
      await e.loadRom(strictRom(), { name: 'linktest-strict.gba' });
      if (i === 0 && hostSave?.length) e.loadSave(hostSave);
      e.reset();
      e.setPlayerCount(2);
      e.setLinkUp(true);
      if (i === 0) {
        e.loadState(hostState);
        e.setPlayerCount(2);
        e.setLinkUp(true);
        e.announceSioMode();
      }
    }
    emus.forEach((e) => e.announceSioMode());
    phones.push(emus);
  }
  try {
    // A en ambos, como en el vídeo: debe completar el handshake.
    for (let f = 0; f < 90; f += 1) {
      for (const emus of phones) stepCoopFrameSliced(emus, [1, 1]);
    }
    for (const emus of phones) {
      for (const e of emus) {
        assert.equal(e.getLinkStats().transfersFinished, 16,
          'handshake completo en ambas consolas y ambos móviles');
        assert.equal(e.getLinkStats().mode, 2, 'modo multijugador');
      }
    }
  } finally {
    for (const emus of phones) for (const e of emus) await e.destroy();
  }
});
