// Desincronización en bucle (Yuri, 2026-12-20, sello 2352): aviso de
// desync y resync todo el rato aunque las consolas fueran idénticas.
// Causa: GBASerialize no escribe todos los bytes del struct del
// estado (~970 B reservados/relleno) y saveState() serializaba sobre
// un malloc sin limpiar: esos bytes eran basura del historial de
// memoria de cada móvil. La huella hashea el estado entero, así que
// nunca coincidía entre móviles y el resync no convergía jamás.
// El test simula dos móviles con el flujo real (cada uno jugando solo
// con su época RTC, ampliación con foto, heap ensuciado con patrones
// distintos y audio drenado solo en la consola local, como la app).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator } from '../public/emulator.mjs';
import { combinedStateHash, stepCoopFrameSliced } from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
function romBytes() {
  const built = join(root, 'native/linklab/linktest.gba');
  if (existsSync(built)) return readFileSync(built);
  const tmp = join(tmpdir(), 'cooplink-linktest.gba');
  execFileSync('python3', [join(root, 'native/linklab/gen_rom.py'), tmp]);
  return readFileSync(tmp);
}
const EPOCH = 1767225600000;

async function makeEmu(i, playerCount, rom) {
  const e = new CoopEmulator({ deviceId: i, playerCount, factory: createCoopLinkModule, volume: 0 });
  await e.create();
  await e.loadRom(rom, { name: 'linktest.gba' });
  return e;
}
function drainAudio(e) {
  const ptr = e.alloc(4096 * 4);
  try { e.call('cl_audio_read', ptr, 4096); } finally { e.free(ptr); }
}
function pollute(e, byte) {
  for (let r = 0; r < 3; r++) {
    const ptr = e.alloc(0x61000);
    e.heap().fill(byte, ptr, ptr + 0x61000);
    e.free(ptr);
    const p2 = e.alloc(12345 + r * 777);
    e.heap().fill(byte ^ 0xff, p2, p2 + 12345 + r * 777);
    e.free(p2);
  }
}

test('coop: la huella coincide entre móviles con heap e historial distintos', async () => {
  const rom = romBytes();
  // Cada uno jugando solo, con su época RTC y su historial de memoria.
  const solos = [];
  for (const [index, frames, byte] of [[0, 450, 0xaa], [1, 700, 0x55]]) {
    const e = await makeEmu(index, 1, rom);
    e.setRtcFakeEpoch(EPOCH + index * 60000);
    e.setLinkUp(false);
    e.reset();
    for (let f = 0; f < frames; f++) {
      e.setKeys(f % 50 < 25 ? 16 : 0);
      e.runCycles(280896);
      drainAudio(e);
    }
    pollute(e, byte);
    solos.push({ state: e.saveState(), save: e.getSave() });
    await e.destroy();
  }
  // Ampliación con foto: los dos móviles montan las dos consolas.
  const phones = [];
  for (const [localIndex, byte] of [[0, 0xaa], [1, 0x55]]) {
    const emus = [];
    for (let i = 0; i < 2; i++) {
      const e = await makeEmu(i, 2, rom);
      e.setRtcFakeEpoch(EPOCH);
      e.reset();
      e.setPlayerCount(2);
      e.setLinkUp(true);
      e.loadState(solos[i].state);
      e.setRtcFakeEpoch(EPOCH);
      e.setPlayerCount(2);
      e.setLinkUp(true);
      e.announceSioMode();
      emus.push(e);
    }
    emus.forEach((e, i) => {
      e.onSioPacket = (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); });
    });
    emus.forEach((e) => { e.announceSioMode(); pollute(e, byte); });
    phones.push({ emus, localIndex });
  }
  try {
    for (let check = 0; check < 4; check++) {
      for (let f = 0; f < 300; f++) {
        const bits = [f % 40 < 20 ? 16 : 0, f % 60 < 30 ? 32 : 0];
        for (const phone of phones) {
          stepCoopFrameSliced(phone.emus, bits);
          drainAudio(phone.emus[phone.localIndex]);
          if (f % 60 === 0) phone.emus.forEach((e) => e.announceSioMode());
        }
      }
      const [a, b] = phones.map((p) => combinedStateHash(p.emus.map((e) => e.saveState())));
      assert.equal(a, b, `comprobación ${check + 1}: huellas iguales entre móviles`);
    }
  } finally {
    for (const phone of phones) for (const e of phone.emus) await e.destroy();
  }
});
