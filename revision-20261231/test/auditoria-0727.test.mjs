// Pasada independiente sobre el sello 0727 (2026-12-20): fallos
// nuevos encontrados con dos móviles simulados y código real.
// 1. Doble toque en recuperar / cambiar contraseña / generar código:
//    dos peticiones en paralelo rotaban la credencial dos veces; el
//    código enseñado podía ser el ya invalidado y el error de la
//    segunda pisaba el éxito de la primera.
// 2. Subidas de la nube solapadas consigo mismas (temporizador +
//    salir + botón): la segunda recibía un 409 de conflicto contra
//    la propia subida anterior. Igual con ajustes de la cuenta: un
//    PUT viejo que llegaba tarde pisaba el nuevo en el servidor.
// 3. Pausa sincronizada: pausar y seguir enseguida dejaba reenvíos
//    de la pausa (1 s y 2,5 s) que volvían a pausar solo al
//    compañero: un móvil pausado y otro jugando.
// 4. Quien crea la sala no podía expulsar a un espectador.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSerialQueue, shouldApplySyncPause } from '../public/logic.mjs';
import { LockstepSession, sampleAhead } from '../public/coop115.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const app = read('public/app.js');

test('cola serie: las subidas propias no se solapan ni se pisan', async () => {
  const queue = createSerialQueue();
  const order = [];
  let base = 'v0';
  const upload = (name, delay) => queue(async () => {
    const seenBase = base;
    await new Promise((r) => setTimeout(r, delay));
    order.push(`${name}:${seenBase}`);
    base = name;
    return name;
  });
  // La primera tarda más: sin cola, la segunda leería la misma base
  // y el servidor la rechazaría con conflicto contra la primera.
  const results = await Promise.all([upload('v1', 30), upload('v2', 0), upload('v3', 0)]);
  assert.deepEqual(results, ['v1', 'v2', 'v3']);
  assert.deepEqual(order, ['v1:v0', 'v2:v1', 'v3:v2']);
  // Un fallo no rompe la cola.
  await assert.rejects(queue(async () => { throw new Error('red'); }));
  assert.equal(await queue(async () => 'ok'), 'ok');
  assert.ok(app.includes('const cloudQueue = createSerialQueue();'));
  assert.ok(app.includes('return cloudQueue(() => uploadCloudInner(options, captured));'));
  assert.ok(app.includes('return cloudQueue(() => downloadCloudInner(options, captured));'));
  assert.ok(app.includes('const settingsQueue = createSerialQueue();'));
});

test('pausa sincronizada: el reenvío viejo no vuelve a pausar', () => {
  // Pausa seq 1, seguir seq 2, reenvío de la pausa seq 1 tarde.
  assert.equal(shouldApplySyncPause(undefined, 1), true);
  assert.equal(shouldApplySyncPause(1, 2), true);
  assert.equal(shouldApplySyncPause(2, 1), false);
  assert.equal(shouldApplySyncPause(2, 2), false);
  assert.equal(shouldApplySyncPause(2, undefined), true); // antigua
  assert.ok(app.includes("state.link?.sendRoomEvent(event, { seq })"));
  assert.ok(app.includes('for (const timer of syncPauseTimers) clearTimeout(timer);'));
  for (const rel of ['server.mjs', 'cloudflare/src/index.js']) {
    assert.ok(read(rel).includes('seq:Number.isInteger(message.seq)?message.seq:undefined'),
      `${rel} reenvía la secuencia de pausa`);
  }
});

test('credenciales y voz: guarda anti-doble-toque', () => {
  for (const marker of ['recoverBusy', 'accountBusy', 'voiceBusy']) {
    assert.ok(app.includes(marker), marker);
  }
});

test('cuatro móviles y espectador: pérdida y duplicados a x2', () => {
  let seed = 777;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const n = 4; const target = 1500;
  const phones = [...Array(n)].map((_, i) => {
    const sess = new LockstepSession({ playerCount: n, localIndex: i, delay: 12 });
    sess.primeInitialFrames();
    return { sess, executed: [] };
  });
  const spectator = new LockstepSession({ playerCount: n, localIndex: -1, delay: 12, spectator: true });
  spectator.primeInitialFrames();
  const specExecuted = [];
  const queue = [];
  let tick = 0;
  while (phones.some((p) => p.sess.frame < target) && tick < target * 8) {
    tick += 1;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].at > tick) continue;
      const q = queue.splice(i, 1)[0];
      if (q.to === 'spec') spectator.applyInputMessage(q.msg);
      else phones[q.to].sess.applyInputMessage(q.msg);
    }
    phones.forEach((p, idx) => {
      for (const m of sampleAhead(p.sess, (f) => ((f + idx * 17) % 61 < 3 ? 8 : 0), 2)) {
        for (const to of [...Array(n).keys(), 'spec']) {
          if (to === idx || rnd() < 0.35) continue;
          queue.push({ at: tick + 1 + Math.floor(rnd() * 12), to, msg: m });
          if (rnd() < 0.1) queue.push({ at: tick + 4, to, msg: m });
        }
      }
    });
    const run = (sess, executed) => {
      let c = 0;
      while (c < 6 && sess.canAdvance()
        && (sess.spectator || sess.frame <= sess.sampledThrough)) {
        const nx = sess.nextFrame();
        if (!nx) break;
        executed.push(nx.bits.join(','));
        c += 1;
      }
    };
    phones.forEach((p) => run(p.sess, p.executed));
    run(spectator, specExecuted);
    if (tick % 50 === 0) {
      for (const p of [...phones.map((x) => x.sess), spectator]) {
        if (p.canAdvance()) continue;
        for (let o = 0; o < n; o += 1) {
          const resend = phones[o].sess.resendMessage(p.frame);
          if (resend) {
            if (p === spectator) spectator.applyInputMessage(resend);
            else p.applyInputMessage(resend);
          }
        }
      }
    }
  }
  assert.ok(phones.every((p) => p.sess.frame >= target));
  const common = Math.min(...phones.map((p) => p.executed.length), specExecuted.length);
  assert.ok(common >= target - 12);
  for (let i = 0; i < common; i += 1) {
    for (let p = 1; p < n; p += 1) assert.equal(phones[p].executed[i], phones[0].executed[i]);
    assert.equal(specExecuted[i], phones[0].executed[i]);
  }
});

// Servidor real desechable: ajustes viejos y expulsar espectador.
const port = 43179;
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
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0727-'));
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

test('servidor: un PUT de ajustes viejo no pisa el nuevo', async () => {
  const user = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'ajustes0727', displayName: 'A', password: 'clave-de-prueba' }),
  });
  const token = user.body.token;
  await request('/api/settings', {
    method: 'PUT', token,
    body: JSON.stringify({ settings: { speed: 4, updatedAt: 2000 } }),
  });
  await request('/api/settings', {
    method: 'PUT', token,
    body: JSON.stringify({ settings: { speed: 1, updatedAt: 1000 } }),
  });
  const got = await request('/api/settings', { token });
  assert.equal(got.body.settings.speed, 4);
  assert.equal(got.body.settings.updatedAt, 2000);
  // Y uno más nuevo sí manda.
  await request('/api/settings', {
    method: 'PUT', token,
    body: JSON.stringify({ settings: { speed: 2, updatedAt: 3000 } }),
  });
  assert.equal((await request('/api/settings', { token })).body.settings.speed, 2);
  assert.ok(read('cloudflare/src/index.js').includes('staleSettings'),
    'Cloudflare tampoco acepta ajustes viejos');
});

test('servidor: expulsar a un espectador funciona y no echa a otro', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0727');
  const guest = await mk('invitado0727');
  const spectator = await mk('espectador0727');
  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Sala 0727', maxPlayers: 2 }),
  });
  const code = room.body.room.code;
  await request('/api/rooms/join', {
    method: 'POST', token: guest.token, body: JSON.stringify({ code }),
  });
  await request('/api/rooms/join', {
    method: 'POST', token: spectator.token,
    body: JSON.stringify({ code, spectator: true }),
  });
  const view = await request(`/api/rooms/${code}`, { token: owner.token });
  const spectatorId = view.body.room.spectators[0].id;
  const expelled = await request(`/api/rooms/${code}/expel`, {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ guestId: spectatorId }),
  });
  assert.equal(expelled.status, 200);
  assert.equal(expelled.body.room.spectators.length, 0);
  assert.equal(expelled.body.room.members.length, 2, 'los jugadores siguen dentro');
  // Reintento por otra ruta: error sin expulsar al jugador que queda.
  const retry = await request(`/api/rooms/${code}/expel`, {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ guestId: spectatorId }),
  });
  assert.equal(retry.status, 400);
  const afterRetry = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.equal(afterRetry.body.room.members.length, 2);
});
