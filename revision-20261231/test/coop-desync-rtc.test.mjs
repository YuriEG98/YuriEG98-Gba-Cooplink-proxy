// Desincronización en cada comprobación (Yuri, 2026-12-19, sello 2104):
// cable transfiriendo y aun así huella distinta cada 300 frames tras
// resync. Causas: RTC de pared distinto por móvil y resync no atómico
// (el invitado cargaba estado viejo con numeración nueva).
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
async function makePhone(rom) {
  const emus = [];
  for (let i = 0; i < 2; i++) {
    const e = new CoopEmulator({ deviceId: i, playerCount: 2, factory: createCoopLinkModule });
    await e.create();
    await e.loadRom(rom, { name: 'linktest.gba' });
    assert.equal(e.setRtcFakeEpoch(EPOCH), true, 'export RTC determinista');
    e.setLinkUp(true);
    e.reset();
    emus.push(e);
  }
  emus.forEach((e, i) => { e.onSioPacket = (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); }); });
  emus.forEach((e) => e.announceSioMode());
  return emus;
}
const hash = (emus) => combinedStateHash(emus.map((e) => e.saveState()));

test('coop: RTC determinista + resync atómico converge con desync inyectado', async () => {
  const rom = romBytes();
  const A = await makePhone(rom); // anfitrión
  const B = await makePhone(rom); // invitado, latencia Render (delay 33)
  try {
    let frame = 0;
    const run = (n, bitsA = [0, 0], bitsB = bitsA) => {
      for (let k = 0; k < n; k++) {
        frame++;
        stepCoopFrameSliced(A, bitsA);
        stepCoopFrameSliced(B, bitsB);
        if (frame % 60 === 0) { A.forEach((e) => e.announceSioMode()); B.forEach((e) => e.announceSioMode()); }
      }
    };
    run(600);
    assert.equal(hash(A), hash(B), 'sin desync: huellas iguales');
    // Inyectar desync: el invitado ejecuta un frame de más (la ROM
    // sintética ignora botones; un frame extra diverge igual).
    stepCoopFrameSliced(B, [0, 0]);
    run(300);
    assert.notEqual(hash(A), hash(B), 'desync inyectado detectado');
    // Resync atómico como sendResync: capturar pausado, mismo frame y
    // mismo delay en ambos; el invitado carga estado+save del anfitrión.
    const states = A.map((e) => e.saveState());
    const saves = A.map((e) => e.getSave());
    B.forEach((e, i) => { e.loadState(states[i]); if (saves[i]?.length) e.loadSave(saves[i]); e.setRtcFakeEpoch(EPOCH); });
    assert.equal(hash(A), hash(B), 'tras resync: huellas iguales al instante');
    for (let check = 0; check < 4; check++) {
      run(300);
      assert.equal(hash(A), hash(B), `comprobación ${check + 1} tras resync sigue en sincronía`);
    }
  } finally {
    for (const e of [...A, ...B]) await e.destroy();
  }
});
