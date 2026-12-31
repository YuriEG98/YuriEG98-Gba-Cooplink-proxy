// Pasada independiente sobre el sello 0751 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Dos resync a la vez (doble toque / orden tardía + desync)
//    rebobinaban al anfitrión tras avanzar: divergencia.
// 2. Trozos con el mismo id de dos remitentes se mezclaban (cargar
//    estado era «load-<hora>» sin usuario) y un paquete completado
//    bloqueaba el del otro remitente.
// 3. Voz: permiso del micrófono lento + salir/cambiar de sala dejaba
//    el micrófono abierto sin sala o dentro de la sala nueva.
// 4. Parar coop cambiando de juego/borrando no avisaba «me voy»:
//    los demás esperaban la gracia entera congelados. Y un
//    «me voy» de la sesión anterior soltaba en la nueva.
// 5. Quien quedó soltado seguía pudiendo pausar para todos por
//    room-event; los reenvíos de pausa entraban en la sala nueva.
// 6. Importar todo / elegir juego en vuelo paraba el coop que
//    arrancó mientras tanto o aplicaba la partida en otra sala.
// 7. Servidor: tamaño de sala 2.5 dejaba entrar a un tercero;
//    ajustes viejos revertían el color nuevo; el espectador se
//    anunciaba «listo» y podía mandar link-ack a los jugadores.
// 8. Ajustes: registro de mando enorme inflaba la sincronización.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockstepSession, ChunkAssembler, chunkMessage, sampleAhead } from '../public/coop115.mjs';
import { sanitizeSettings } from '../public/settings.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('app: una sola resync, voz con sala, aviso al parar, pausa e importar', () => {
  assert.ok(app.includes('if (coop.resyncSending) return coop.resyncSending;'));
  assert.ok(app.includes('if (state.coop !== coop || !coop.ready) return;'));
  assert.ok(app.includes('voiceStream.getTracks().forEach((t) => t.stop());'));
  assert.ok(app.includes('cambiaste de sala mientras dabas el permiso'));
  assert.ok(app.includes("if (invalidate && coop.ready && !coop.spectator)"));
  assert.ok(app.includes('signal.sessionId !== state.coop.sessionId) return;'));
  assert.ok(app.includes('senderIndex >= 0 && !state.coop.session.dropped.has(senderIndex)'));
  assert.ok(app.includes('pauseRoomCode'));
  assert.ok(app.includes('importRoomCode'));
  assert.ok(app.includes('state.pendingImportBundle = bundle;'));
  assert.ok(app.includes('if (state.room && !state.coop) await useLibraryGame(record.hash);'));
  assert.ok(app.includes('load-${state.user.id}-'));
  const cf = read('cloudflare/src/index.js');
  assert.ok(cf.includes('Math.floor(Number(body.maxPlayers))'));
  assert.ok(cf.includes('!staleSettings && /^#[0-9a-f]{6}$/i'));
  assert.ok(cf.includes('attachment.spectator ? false : message.ready'));
});

test('trozos: mismo id de dos remitentes no se mezcla ni se bloquea', () => {
  const a = chunkMessage('load-abc', 'load-state',
    new Uint8Array(20000).fill(1), { bundleId: 'load-abc', fromId: 'userA' });
  const b = chunkMessage('load-abc', 'load-state',
    new Uint8Array(20000).fill(2), { bundleId: 'load-abc', fromId: 'userB' });
  const asm = new ChunkAssembler();
  const outs = [];
  // Intercalados: meta de B primero, luego trozos de A y de B.
  const feed = (c, fromId) => {
    const out = asm.add({ ...c, fromId });
    if (out) outs.push(out);
  };
  feed(b[0], 'userB');
  for (let i = 1; i < a.length; i += 1) feed(a[i], 'userA');
  feed(a[0], 'userA');
  for (let i = 1; i < b.length; i += 1) feed(b[i], 'userB');
  assert.equal(outs.length, 2);
  const byFrom = Object.fromEntries(outs.map((o) => [o.meta.fromId, o]));
  assert.ok(byFrom.userA.bytes.every((v) => v === 1));
  assert.ok(byFrom.userB.bytes.every((v) => v === 2));
  // Duplicado del mismo remitente sigue ignorado.
  assert.equal(asm.add({ ...a[0], fromId: 'userA' }), null);
});

test('ajustes: registro de mando enorme no infla la sincronización', () => {
  const s = sanitizeSettings({
    gamepadMapping: { v: 2, mapping: { a: [0] }, relleno: 'x'.repeat(20000) },
  });
  assert.equal(s.gamepadMapping, null);
  const ok = sanitizeSettings({
    gamepadMapping: { v: 2, mapping: { a: [0] }, customized: true, updatedAt: 1 },
  });
  assert.ok(ok.gamepadMapping);
});

test('lockstep 2/3/4 y espectador con pérdida, duplicados y reorden', () => {
  for (const n of [2, 3, 4]) {
    let seed = 7000 + n;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const target = 500;
    const phones = [...Array(n)].map((_, i) => {
      const sess = new LockstepSession({ playerCount: n, localIndex: i, delay: 10 });
      sess.primeInitialFrames();
      return { sess, executed: [] };
    });
    const spectator = new LockstepSession(
      { playerCount: n, localIndex: -1, delay: 10, spectator: true });
    spectator.primeInitialFrames();
    const specExecuted = [];
    const queue = [];
    let tick = 0;
    const deliver = () => {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].at > tick) continue;
        const q = queue.splice(i, 1)[0];
        if (q.to === 'spec') spectator.applyInputMessage(q.msg);
        else phones[q.to].sess.applyInputMessage(q.msg);
      }
    };
    const run = (sess, executed) => {
      let c = 0;
      while (c < 16 && sess.canAdvance()
        && (sess.spectator || sess.frame <= sess.sampledThrough)) {
        const nx = sess.nextFrame();
        if (!nx) break;
        executed.push(nx.bits.join(','));
        c += 1;
      }
    };
    while (phones.some((p) => p.sess.frame < target) && tick < target * 10) {
      tick += 1;
      deliver();
      phones.forEach((p, idx) => {
        for (const m of sampleAhead(p.sess, (f) => ((f + idx * 11) % 37 < 2 ? 1 : 0), 2)) {
          for (const to of [...Array(n).keys(), 'spec']) {
            if (to === idx || rnd() < 0.35) continue;
            queue.push({ at: tick + 1 + Math.floor(rnd() * 9), to, msg: m });
            if (rnd() < 0.15) queue.push({ at: tick + 4, to, msg: m });
          }
        }
      });
      phones.forEach((p) => run(p.sess, p.executed));
      run(spectator, specExecuted);
      if (tick % 30 === 0) {
        for (const p of [...phones.map((x) => x.sess), spectator]) {
          if (p.canAdvance()) continue;
          for (let o = 0; o < n; o += 1) {
            const resend = phones[o].sess.resendMessage(p.frame);
            if (resend) p.applyInputMessage(resend);
          }
        }
      }
    }
    for (let drain = 0; drain < 300 && spectator.frame < target - 10; drain += 1) {
      tick += 1;
      deliver();
      if (!spectator.canAdvance()) {
        for (let o = 0; o < n; o += 1) {
          const resend = phones[o].sess.resendMessage(spectator.frame);
          if (resend) spectator.applyInputMessage(resend);
        }
      }
      run(spectator, specExecuted);
    }
    assert.ok(phones.every((p) => p.sess.frame >= target), `${n} jugadores avanzan`);
    const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
    assert.ok(common >= target - 10, `${n}: espectador sigue (${common})`);
    for (let i = 0; i < common; i += 1) {
      for (let p = 1; p < n; p += 1) assert.equal(phones[p].executed[i], phones[0].executed[i]);
      assert.equal(specExecuted[i], phones[0].executed[i]);
    }
  }
});

// Servidor real desechable: tamaño entero, color, espectador.
const port = 43191;
const base = `http://127.0.0.1:${port}`;
let child; let dataDir;
async function request(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0751-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch(base)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
});
after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('servidor: tamaño entero, color no pisado, espectador sin listo ni ack', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0751');
  const guest = await mk('invit0751');
  const third = await mk('terc0751');
  const spec = await mk('spec0751');
  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Fraccion', maxPlayers: 2.5 }),
  });
  assert.equal(room.body.room.maxPlayers, 2);
  const code = room.body.room.code;
  assert.equal((await request('/api/rooms/join', {
    method: 'POST', token: guest.token, body: JSON.stringify({ code }),
  })).status, 200);
  assert.equal((await request('/api/rooms/join', {
    method: 'POST', token: third.token, body: JSON.stringify({ code }),
  })).status, 409, 'el tercero no entra en una sala de 2');
  const patch = await request(`/api/rooms/${code}`, {
    method: 'PATCH', token: owner.token, body: JSON.stringify({ maxPlayers: 3.9 }),
  });
  assert.equal(patch.body.room.maxPlayers, 3);

  await request('/api/settings', {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({ settings: { speed: 4, updatedAt: Date.now() }, color: '#111111' }),
  });
  const stale = await request('/api/settings', {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({
      settings: { speed: 1, updatedAt: Date.now() - 100000 }, color: '#222222',
    }),
  });
  assert.equal(stale.body.settings.speed, 4);
  assert.equal(stale.body.color, '#111111', 'ajustes viejos no revierten el color');

  await request('/api/rooms/join', {
    method: 'POST', token: spec.token, body: JSON.stringify({ code, spectator: true }),
  });
  const ownerMsgs = [];
  const specMsgs = [];
  const wsOwner = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', owner.token]);
  const wsSpec = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', spec.token]);
  wsOwner.onmessage = (e) => ownerMsgs.push(JSON.parse(e.data));
  wsSpec.onmessage = (e) => specMsgs.push(JSON.parse(e.data));
  await Promise.all([
    new Promise((r) => { wsOwner.onopen = r; }),
    new Promise((r) => { wsSpec.onopen = r; }),
  ]);
  await new Promise((r) => setTimeout(r, 200));
  ownerMsgs.length = 0; specMsgs.length = 0;
  wsSpec.send(JSON.stringify({ v: 1, type: 'hello', ready: true }));
  wsSpec.send(JSON.stringify({ v: 1, type: 'link-ack', seq: 42 }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(ownerMsgs.filter((m) => m.type === 'peer-ready').length, 0,
    'el espectador no se anuncia listo');
  assert.equal(ownerMsgs.filter((m) => m.type === 'link-ack').length, 0,
    'el espectador no manda ack a los jugadores');
  assert.ok(specMsgs.some((m) => m.type === 'ready' && m.ready === false));
  assert.ok(specMsgs.some((m) => m.code === 'spectator-read-only'));
  wsOwner.close(); wsSpec.close();
});
