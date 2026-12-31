// Pasada independiente sobre el sello 0649 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Huella de época vieja en vuelo tras resync: falsa desincronización.
// 2. Deuda de ciclos de rodaja distinta tras cargar estado/foto:
//    consolas desplazadas miles de ciclos, huella distinta, resync
//    que no converge (también espectador y foto reenviada).
// 3. Foto reenviada y resync sin lista de soltados: esperar para
//    siempre botones de quien ya estaba fuera (3-4 jugadores).
// 4. Cargar estado sin paquete: reaplicaba las órdenes anteriores
//    cada tick y al descartar divergía en silencio.
// 5. Trozos con mismo id y otro tipo se mezclaban.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LockstepSession, ChunkAssembler, chunkMessage, sampleAhead,
  stepCoopFrameSliced,
} from '../public/coop115.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('huella de época vieja no provoca desincronización falsa', () => {
  const sess = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  sess.frame = 650;
  sess.resetToFrame(654, { epoch: 1 }); // resync
  // Huella del compañero de ANTES del resync (época 0, frame 900).
  assert.equal(sess.recordHash(900, 1, 'vieja', 0).status, 'ignored');
  sess.frame = 900;
  assert.equal(sess.recordHash(900, 0, 'nueva', 1).status, 'waiting');
  assert.equal(sess.recordHash(900, 1, 'nueva', 1).status, 'in-sync');
  // Y la app filtra también para el espectador y pasa la época.
  assert.ok(app.includes("message.epoch !== coop.session.epoch"));
  assert.ok(app.includes('recordHash(message.frame, message.player, message.hash, message.epoch)'));
});

test('deuda de ciclos: misma deuda de foto, mismos ciclos pedidos', () => {
  const mk = (debt) => ({
    _coopCycleDebt: debt, asked: 0,
    setKeys() {},
    runCycles(c) { this.asked += c; return c + 100; },
  });
  const host = [mk(1234), mk(777)];
  const guestSameDebt = [mk(1234), mk(777)];
  const guestZeroDebt = [mk(0), mk(0)];
  stepCoopFrameSliced(host, [0, 0]);
  stepCoopFrameSliced(guestSameDebt, [0, 0]);
  stepCoopFrameSliced(guestZeroDebt, [0, 0]);
  assert.equal(
    host[0].asked + host[1].asked,
    guestSameDebt[0].asked + guestSameDebt[1].asked,
    'con la deuda de la foto, ambos móviles piden los mismos ciclos',
  );
  assert.notEqual(
    host[0].asked + host[1].asked,
    guestZeroDebt[0].asked + guestZeroDebt[1].asked,
    'sin ella, las consolas quedan desplazadas (el fallo)',
  );
  // La deuda viaja en la foto y se restaura en todos los caminos.
  assert.ok(app.includes('debts: coop.emulators.map((e) => e._coopCycleDebt || 0)'));
  assert.ok(app.includes('applyCycleDebts(coop, bundle.debts)'), 'cargar estado');
  assert.ok(app.includes('applyCycleDebts(coop, result.meta.debts || bundle.debts)'), 'resync');
  assert.ok(app.includes('applyCycleDebts(coop, snapshot.debts)'), 'foto/espectador');
  const emu = read('public/emulator.mjs');
  assert.ok(!emu.slice(emu.indexOf('loadState(input)'),
    emu.indexOf('// --- trucos')).includes('_coopCycleDebt = 0'),
  'loadState no pone la deuda a cero: se restaura la de la foto');
});

test('foto reenviada y resync llevan los soltados', () => {
  const resend = app.slice(app.indexOf('function resendOpenSnapshot'),
    app.indexOf('function handleOpenHello'));
  assert.ok(resend.includes('droppedIds: droppedIdsOf(coop)'),
    'resendOpenSnapshot anuncia los soltados');
  assert.ok(app.includes('droppedIds: droppedIdsOf(coop), debts:'),
    'sendResync anuncia los soltados');
  assert.ok(app.includes('coop.session.setDroppedPlayers('),
    'quien recibe el resync reconcilia los soltados enteros (0703)');
});

test('cargar estado sin paquete: ni reaplica ni diverge en silencio', () => {
  assert.ok(app.includes('next.commands.slice(ci)'),
    'al esperar el paquete solo quedan las órdenes no aplicadas');
  assert.ok(!app.includes('se ha descartado: la partida sigue como estaba'),
    'ya no se descarta divergiendo en silencio');
  assert.ok(app.includes('Cargar estado sin paquete tras 10 s: resincronizando'));
});

test('trozos con mismo id y otro tipo no se mezclan', () => {
  const asm = new ChunkAssembler();
  const a = chunkMessage('x', 'resync', new Uint8Array(7000).fill(1), { sessionId: 's1' });
  const b = chunkMessage('x', 'load-state', new Uint8Array(7000).fill(2), { bundleId: 'l1' });
  assert.equal(asm.add(a[0]), null);
  assert.equal(asm.add(b[1]), null, 'trozo de otro tipo ignorado');
  const done = asm.add(a[1]);
  assert.equal(done.kind, 'resync');
  assert.equal(done.meta.sessionId, 's1');
  assert.ok(done.bytes.every((v) => v === 1));
});

test('dos móviles simulados: pérdida, duplicados y reorden a x4', () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const speed = 4; const delay = 14; const target = 3000;
  const phones = [0, 1].map((i) => {
    const sess = new LockstepSession({ playerCount: 2, localIndex: i, delay });
    sess.primeInitialFrames();
    sess.redundancyFrames = 40 * speed;
    return { sess, executed: [] };
  });
  const queue = [];
  const bitsFor = (p, f) => ((f * 7 + p * 131) % 97 < 3 ? 0x10 : ((f + p) % 53 < 2 ? 0x40 : 0));
  let tick = 0;
  while (phones.some((p) => p.sess.frame < target) && tick < target * 4) {
    tick += 1;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at <= tick) {
        const q = queue.splice(i, 1)[0];
        phones[q.to].sess.applyInputMessage(q.msg);
      }
    }
    phones.forEach((p, idx) => {
      const msgs = sampleAhead(p.sess, (f) => bitsFor(idx, f), speed);
      msgs.forEach((m, i) => {
        if (i !== msgs.length - 1 && (i + 1) % 32 !== 0) return;
        if (rnd() < 0.35) return; // pérdida
        queue.push({ at: tick + 1 + Math.floor(rnd() * 16), to: 1 - idx, msg: m });
        if (rnd() < 0.15) queue.push({ at: tick + 3, to: 1 - idx, msg: m }); // duplicado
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
      if (!p.sess.canAdvance() && tick % 120 === 0) {
        const resend = phones[1 - idx].sess.resendMessage(p.sess.frame);
        if (resend) queue.push({ at: tick + 3, to: idx, msg: resend });
      }
    });
  }
  assert.ok(phones.every((p) => p.sess.frame >= target), 'ambos llegan');
  const common = Math.min(phones[0].executed.length, phones[1].executed.length);
  for (let i = 0; i < common; i += 1) {
    assert.equal(phones[0].executed[i], phones[1].executed[i], `frame ${i} idéntico`);
  }
});
