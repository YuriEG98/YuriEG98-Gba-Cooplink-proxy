// Pasada independiente sobre el sello 0703 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Foto de espectador/reenvío sin época: tras cualquier resync
//    previo, quien recibía la foto nacía en época 0 y los botones
//    (época mayor) se guardaban como «de época futura» sin aplicarse
//    nunca: partida congelada aunque la foto llegara bien.
// 2. Soltados divergentes: el resync solo añadía soltados. Si un
//    móvil había soltado a quien sigue activo, tras resincronizar
//    seguía rellenando sus botones a 0 e ignorando los de verdad;
//    y si había soltado a quien coordina, rechazaba su resync.
// 3. Resync vieja que llega tarde rebobinaba frame y época.
// 4. Primer trozo con meta grande (trucos de 4 jugadores) pasaba
//    del límite de 16 KB del relé y la foto se rechazaba entera.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, ChunkAssembler, chunkMessage, sampleAhead,
  sanitizeCheatList,
} from '../public/coop115.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('espectador tras resync: la foto lleva la época y los botones entran', () => {
  // Jugadores en época 2 (dos resyncs ya hechos), frame 1000.
  const players = [0, 1].map((i) => {
    const sess = new LockstepSession({ playerCount: 2, localIndex: i, delay: 4 });
    sess.resetToFrame(1000, { epoch: 2 });
    return sess;
  });
  // Espectador que nace de la foto con la época de la sesión.
  const spectator = new LockstepSession({
    playerCount: 2, localIndex: -1, delay: 4, spectator: true,
  });
  spectator.resetToFrame(1000, { prime: false, epoch: 2 });
  for (const sess of players) {
    const msg = sess.sampleLocalInput(0x10);
    assert.equal(msg.epoch, 2);
    assert.ok(spectator.applyInputMessage(msg) >= 1,
      'el botón de época 2 entra en el espectador de época 2');
  }
  // Y la época viaja en todos los caminos de foto.
  assert.ok(app.includes('epoch: snapCoop.session.epoch') || app.includes('epoch: coop.session.epoch'),
    'foto reenviada anuncia la época');
  assert.ok(app.includes('epoch: snapCoop.session.epoch'),
    'foto de espectador anuncia la época');
  assert.ok(app.includes('epoch: Number.isInteger(snapshot.epoch)'),
    'beginCoopSession entra en la época de la foto');
  assert.ok(app.includes('epoch = Number.isInteger(meta.epoch)'),
    'la meta del paquete lleva la época');
});

test('soltados reconciliados enteros en el resync (3 jugadores)', () => {
  const a = new LockstepSession({ playerCount: 3, localIndex: 0, delay: 2 });
  a.primeInitialFrames();
  a.dropPlayer(2); // este móvil soltó al 3 por un corte suyo
  assert.ok(a.dropped.has(2));
  // Quien coordina dice que no hay soltados: el 3 vuelve a contar.
  assert.equal(a.setDroppedPlayers([]), true);
  assert.equal(a.dropped.size, 0);
  const fromThird = new LockstepSession({ playerCount: 3, localIndex: 2, delay: 2 });
  fromThird.primeInitialFrames();
  const msg = fromThird.sampleLocalInput(0x40);
  assert.ok(a.applyInputMessage(msg) >= 1, 'sus botones ya no se ignoran');
  // Y al revés: la lista del coordinador también suelta.
  assert.equal(a.setDroppedPlayers([2]), true);
  assert.ok(a.dropped.has(2));
  // Tu propio asiento nunca se toca en la reconciliación.
  assert.equal(a.setDroppedPlayers([0, 2]), false);
  assert.ok(!a.dropped.has(0));
  // La app reconcilia entero y no rechaza el resync de quien coordina
  // aunque este móvil lo tuviera soltado.
  assert.ok(app.includes('coop.session.setDroppedPlayers('));
  assert.ok(!app.includes('!coop.session.dropped.has(coop.playerIds.indexOf(result.meta.fromId))'),
    'el resync ya no se rechaza por tener soltado al remitente');
  assert.ok(app.includes('result.meta.droppedIds.includes(state.user.id)'),
    'si quien coordina me soltó a mí, salgo y me reconecto solo');
});

test('resync vieja que llega tarde no rebobina la sesión', () => {
  assert.ok(app.includes('result.meta.epoch <= coop.session.epoch'),
    'solo vale una época más nueva que la mía');
});

test('primer trozo con meta grande cabe en el límite del relé', () => {
  const cheats = sanitizeCheatList(Array.from({ length: 32 }, () => ({
    name: 'x'.repeat(80),
    code: '12345678 12345678 '.repeat(20),
  })));
  const start = {
    playerIds: ['a', 'b', 'c', 'd'],
    players: [0, 1, 2, 3].map((i) => ({ id: `p${i}`, cheats })),
  };
  const bytes = new Uint8Array(800000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
  const chunks = chunkMessage('open-snapshot-x', 'open-session-snapshot',
    bytes, { start, joinerId: 'd' });
  for (const chunk of chunks) {
    // LS2: + JSON dentro de la trama link (límite 16 KB del servidor).
    assert.ok(JSON.stringify(chunk).length + 4 <= 16 * 1024,
      `trozo ${chunk.index} dentro del límite`);
  }
  const asm = new ChunkAssembler();
  let done = null;
  for (const chunk of [...chunks].reverse()) done = asm.add(chunk) || done;
  assert.ok(done, 'la foto reensambla entera');
  assert.equal(done.bytes.length, bytes.length);
  assert.ok(done.bytes.every((v, i) => v === bytes[i]));
  assert.equal(done.meta.joinerId, 'd');
});

test('tres móviles y espectador: pérdida, duplicados y reorden en época 2', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const delay = 10; const target = 1800; const speed = 2;
  const phones = [0, 1, 2].map((i) => {
    const sess = new LockstepSession({ playerCount: 3, localIndex: i, delay });
    sess.resetToFrame(0, { epoch: 2 });
    sess.redundancyFrames = 40 * speed;
    return { sess, executed: [] };
  });
  const spectator = new LockstepSession({
    playerCount: 3, localIndex: -1, delay, spectator: true,
  });
  spectator.resetToFrame(0, { epoch: 2 }); // foto de frame 0: rellena el retraso
  const specExecuted = [];
  const queue = [];
  const bitsFor = (p, f) => ((f * 11 + p * 77) % 89 < 3 ? 0x08 : ((f + p) % 41 < 2 ? 0x01 : 0));
  let tick = 0;
  while (phones.some((p) => p.sess.frame < target) && tick < target * 6) {
    tick += 1;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at > tick) continue;
      const q = queue.splice(i, 1)[0];
      if (q.to === 'spec') spectator.applyInputMessage(q.msg);
      else phones[q.to].sess.applyInputMessage(q.msg);
    }
    phones.forEach((p, idx) => {
      const msgs = sampleAhead(p.sess, (f) => bitsFor(idx, f), speed);
      msgs.forEach((m, i) => {
        if (i !== msgs.length - 1 && (i + 1) % 32 !== 0) return;
        for (const to of [0, 1, 2, 'spec']) {
          if (to === idx || rnd() < 0.3) continue; // pérdida
          queue.push({ at: tick + 1 + Math.floor(rnd() * 12), to, msg: m });
          if (rnd() < 0.12) queue.push({ at: tick + 4, to, msg: m }); // duplicado
        }
      });
    });
    phones.forEach((p, idx) => {
      let n = 0;
      while (n < speed * 2 && p.sess.canAdvance()
        && p.sess.frame <= p.sess.sampledThrough) {
        const nx = p.sess.nextFrame();
        if (!nx) break;
        p.executed.push(nx.bits.join(','));
        n += 1;
      }
      if (!p.sess.canAdvance() && tick % 90 === 0) {
        for (let other = 0; other < 3; other += 1) {
          if (other === idx) continue;
          const resend = phones[other].sess.resendMessage(p.sess.frame);
          if (resend) queue.push({ at: tick + 3, to: idx, msg: resend });
        }
      }
    });
    let n = 0;
    while (n < speed * 2 && spectator.canAdvance()) {
      const nx = spectator.nextFrame();
      if (!nx) break;
      specExecuted.push(nx.bits.join(','));
      n += 1;
    }
    if (!spectator.canAdvance() && tick % 90 === 0) {
      for (let other = 0; other < 3; other += 1) {
        const resend = phones[other].sess.resendMessage(spectator.frame);
        if (resend) queue.push({ at: tick + 3, to: 'spec', msg: resend });
      }
    }
  }
  assert.ok(phones.every((p) => p.sess.frame >= target), 'los tres llegan');
  assert.ok(spectator.frame >= target - delay, 'el espectador sigue la partida');
  const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
  for (let i = 0; i < common; i += 1) {
    assert.equal(phones[1].executed[i], phones[0].executed[i], `frame ${i} 1=2`);
    assert.equal(phones[2].executed[i], phones[0].executed[i], `frame ${i} 1=3`);
    assert.equal(specExecuted[i], phones[0].executed[i], `frame ${i} espectador`);
  }
});

// 5. Espectador con consolas recién creadas: al cargar la foto se
//    perdían los bits SC/SD de RCNT y la huella difería para siempre
//    en ese byte; pedía foto nueva en cada comprobación.
test('espectador WASM: foto a mitad de sesión y huella idéntica después', async () => {
  const { CoopEmulator } = await import('../public/emulator.mjs');
  const { stepCoopFrameSliced, combinedStateHash } = await import('../public/coop115.mjs');
  const { existsSync, readFileSync: readSync } = await import('node:fs');
  const romPath = new URL('../native/linklab/linktest.gba', import.meta.url);
  assert.ok(existsSync(romPath), 'ROM sintética de linklab presente');
  const rom = readSync(romPath);
  async function makePhone() {
    const emus = [];
    for (let i = 0; i < 2; i += 1) {
      const e = await CoopEmulator.create({
        deviceId: i, playerCount: 2, volume: 0,
        onSioPacket: (p) => emus.forEach((o, j) => { if (j !== i) o.sioReceive(p); }),
      });
      emus.push(e);
      await e.loadRom(rom, { name: 'linktest.gba' });
      e.setRtcFakeEpoch(1767225600000);
      e.reset(); e.setPlayerCount(2); e.setLinkUp(true);
    }
    emus.forEach((e) => e.announceSioMode());
    return emus;
  }
  const hash = (emus) => combinedStateHash(
    emus.flatMap((e) => [e.saveState(), e.getSave() || new Uint8Array(0)]));
  const A = await makePhone();
  let B = null;
  try {
    for (let f = 0; f < 301; f += 1) {
      stepCoopFrameSliced(A, [f % 120 < 30 ? 1 : 0, 0]);
      if ((f + 1) % 60 === 0) A.forEach((e) => e.announceSioMode());
    }
    const states = A.map((e) => e.saveState());
    const saves = A.map((e) => e.getSave());
    const debts = A.map((e) => e._coopCycleDebt || 0);
    B = [];
    for (let i = 0; i < 2; i += 1) {
      const e = await CoopEmulator.create({
        deviceId: i, playerCount: 2, volume: 0,
        onSioPacket: (p) => B.forEach((o, j) => { if (j !== i) o.sioReceive(p); }),
      });
      B.push(e);
      await e.loadRom(rom, { name: 'linktest.gba' });
      if (saves[i]?.length) e.loadSave(saves[i]);
      e.setRtcFakeEpoch(1767225600000);
      e.reset(); e.setPlayerCount(2); e.setLinkUp(true);
      e.loadState(states[i]);
      e.setRtcFakeEpoch(1767225600000);
      e.setPlayerCount(2); e.setLinkUp(true); e.announceSioMode();
    }
    B.forEach((e) => e.announceSioMode());
    B.forEach((e, i) => { e._coopCycleDebt = debts[i]; });
    for (let f = 301; f < 601; f += 1) {
      const bits = [f % 120 < 30 ? 1 : 0, 0];
      stepCoopFrameSliced(A, bits);
      stepCoopFrameSliced(B, bits);
      if ((f + 1) % 60 === 0) {
        A.forEach((e) => e.announceSioMode());
        B.forEach((e) => e.announceSioMode());
      }
    }
    assert.equal(hash(B), hash(A), 'huella del espectador igual que la sesión');
  } finally {
    for (const e of [...A, ...(B || [])]) await e.destroy();
  }
});
