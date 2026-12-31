// Pasada independiente sobre el sello 0806 (2026-12-20): fallos
// encontrados con servidor real desechable y dos móviles simulados.
// 1. Expulsar sin guestId (o vacío) expulsaba al primer invitado.
// 2. JSON malformado daba 500 en ambos servidores; en Node, un cuerpo
//    demasiado grande (413) sin drenar envenenaba la conexión y la
//    siguiente petición se reseteaba.
// 3. Una ruta con el sello viejo ganaba la carrera de actualización y
//    ocultaba la compilación nueva de otra ruta («ya estás al día»).
// 4. La sala donde estás de espectador desaparecía de tu lista al
//    reabrir la app (/api/me solo traía salas de jugador).
// 5. Presencia con nombre/objeto o huella numérica se guardaba como
//    «[object Object]»/«123»; ping sin acotar.
// 6. La voz podía ir a un espectador (pista añadida a su peer).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockstepSession, sampleAhead } from '../public/coop115.mjs';
import { checkForUpdate } from '../public/session.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('app: voz no va a espectadores y su sala se lista sin Borrar', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('function isSpectatorId(userId)'));
  assert.ok(app.includes('if (isSpectatorId(userId)) continue; // la voz no va a espectadores'));
  assert.ok(app.includes("room.isSpectator ? ' · estás de espectador'"));
  assert.ok(app.includes('const isOwner = room.ownerId') && app.includes('room.members?.some((m) => m.isYou && m.isOwner)'),
    'Borrar solo se ofrece al dueño (sello 1321)');
  assert.ok(app.includes('if (room.isSpectator || !isOwner) row.append(button);'));
  for (const src of [read('server.mjs'), read('cloudflare/src/index.js')]) {
    assert.ok(src.includes("typeof body.guestId !== 'string' || !body.guestId"));
    assert.ok(src.includes("(room.spectatorIds || []).includes(user.id)"));
    assert.ok(src.includes("error.statusCode = 400;"));
  }
});

test('actualización: una ruta con sello viejo no oculta la nueva', async () => {
  const fakeFetch = async (url) => {
    const stale = url.includes('onrender.com') && !url.includes('proxy-1');
    await new Promise((r) => setTimeout(r, stale ? 10 : 200));
    const build = stale ? '20261220-0806' : '20261220-9999';
    return {
      ok: true,
      json: async () => ({
        version: '1.1.5', build,
        downloadUrl: `/download/GBA-Cooplink-1.1.5.apk?b=${build}`,
      }),
    };
  };
  const res = await checkForUpdate({
    fetchFn: fakeFetch, currentVersion: '1.1.5',
    currentBuild: '20261220-0806', timeoutMs: 3000,
  });
  assert.equal(res.status, 'update');
  assert.equal(res.remote.build, '20261220-9999');
});

test('dos móviles 2/3/4 y espectador con pérdida/duplicados/reorden', () => {
  for (const [n, speed, spectator] of [[2, 4, true], [3, 2, false], [4, 4, true]]) {
    const phones = [...Array(n)].map((_, i) => {
      const s = new LockstepSession({ playerCount: n, localIndex: i, delay: 10 });
      s.primeInitialFrames();
      return s;
    });
    const spec = spectator
      ? (() => { const s = new LockstepSession({ playerCount: n, spectator: true, delay: 10 }); s.resetToFrame(0, { prime: true }); return s; })()
      : null;
    const all = spec ? [...phones, spec] : phones;
    const executed = all.map(() => []);
    const queue = [];
    let tick = 0; let guard = 0;
    while (phones.some((s) => s.frame < 480) && guard++ < 20000) {
      tick += 1;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].at <= tick) { all[queue[i].to].applyInputMessage(queue[i].msg); queue.splice(i, 1); }
      }
      phones.forEach((s, idx) => {
        for (const m of sampleAhead(s, (f) => ((f * 7 + idx * 13) % 31 < 3 ? 1 : 0), speed)) {
          all.forEach((other, j) => {
            if (j === idx || Math.random() < 0.15) return;
            queue.push({ at: tick + Math.floor(Math.random() * 4), to: j, msg: m });
            if (Math.random() < 0.1) queue.push({ at: tick + 1, to: j, msg: m });
          });
        }
      });
      all.forEach((s, j) => {
        let c = 0;
        while (s.canAdvance() && (j >= n || s.frame <= s.sampledThrough) && c++ < speed * 2) {
          const nx = s.nextFrame();
          if (!nx) break;
          executed[j][nx.frame] = nx.bits.join(',');
        }
      });
    }
    const upto = Math.min(...all.map((s) => s.frame));
    assert.ok(upto >= 480, `${n} jugadores x${speed} llegan a 480 (${upto})`);
    for (let f = 0; f < upto; f += 1) {
      assert.ok(executed.every((e) => e[f] === executed[0][f]), `bits iguales frame ${f}`);
    }
  }
});

const port = 43193;
const base = `http://127.0.0.1:${port}`;
let child; let dataDir;
async function request(path, { token, raw, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    body: raw !== undefined ? raw : options.body,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-0806-'));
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

test('servidor: expulsar sin guestId, JSON roto, 413, espectador en /api/me, presencia', async () => {
  const mk = async (name) => (await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, displayName: name, password: 'clave-de-prueba' }),
  })).body;
  const owner = await mk('dueno0806');
  const guest = await mk('invit0806');
  const spec = await mk('spec0806');

  // 2. JSON malformado: 400 controlado, nunca 500.
  for (const raw of ['{bad', '{"a":}', '[[[']) {
    const res = await request('/api/login', { method: 'POST', raw });
    assert.equal(res.status, 400, `login con ${raw} es 400`);
  }

  const room = await request('/api/rooms', {
    method: 'POST', token: owner.token,
    body: JSON.stringify({ name: 'Auditoria0806', maxPlayers: 2 }),
  });
  const code = room.body.room.code;
  await request('/api/rooms/join', {
    method: 'POST', token: guest.token, body: JSON.stringify({ code }),
  });
  await request('/api/rooms/join', {
    method: 'POST', token: spec.token, body: JSON.stringify({ code, spectator: true }),
  });

  // 1. Sin guestId o vacío: 400 y nadie sale.
  for (const body of [{}, { guestId: '' }, { guestId: null }]) {
    const res = await request(`/api/rooms/${code}/expel`, {
      method: 'POST', token: owner.token, body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expulsar con ${JSON.stringify(body)} es 400`);
  }
  const view = await request(`/api/rooms/${code}`, { token: owner.token });
  assert.equal(view.body.room.members.length, 2, 'nadie expulsado sin guestId');

  // 4. La sala de espectador sale en /api/me marcada como tal.
  const me = await request('/api/me', { token: spec.token });
  const specRoom = me.body.rooms.find((r) => r.code === code);
  assert.ok(specRoom, 'la sala de espectador aparece en /api/me');
  assert.equal(specRoom.isSpectator, true);

  // 5. Presencia con tipos raros: nada de «[object Object]».
  const pres = await request(`/api/rooms/${code}/presence`, {
    method: 'POST', token: owner.token,
    body: JSON.stringify({
      activity: 'playing',
      game: { hash: 123, name: { x: 1 }, version: [], build: {}, pingMs: 999999, size: 'x' },
    }),
  });
  const mine = pres.body.room.members.find((m) => m.id === owner.user.id);
  assert.equal(mine.game.name, '');
  assert.equal(mine.game.hash, '');
  assert.equal(mine.game.build, '');
  assert.equal(mine.game.pingMs, 10000);
  assert.equal(mine.game.size, 0);

  // 2b. Cuerpo enorme: 413 y la siguiente petición sigue viva.
  const huge = await request(`/api/rooms/${code}/save`, {
    method: 'PUT', token: owner.token,
    body: JSON.stringify({
      data: Buffer.alloc(1024 * 1024, 9).toString('base64'), gameHash: 'g',
    }),
  });
  assert.equal(huge.status, 413);
  const after413 = await request(`/api/rooms/${code}/save-history`, { token: owner.token });
  assert.equal(after413.status, 200, 'tras el 413 la conexión no se resetea');
});
