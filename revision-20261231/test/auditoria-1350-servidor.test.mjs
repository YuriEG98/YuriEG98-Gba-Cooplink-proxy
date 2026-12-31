// Auditoría sello 20261220-1350 (servidor): Node y proxy Render
// reales en local; Cloudflare por fuente (el Worker importa
// cloudflare:workers y no corre en Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const cf = read('../cloudflare/src/index.js');
const nodeServer = read('../server.mjs');

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    }, 3000);
    socket.on('data', (c) => chunks.push(c));
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      if (chunks.length) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(error);
    });
  });
}

async function startNode(port, extraEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1350-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      GBA_COOPLINK_DATA_DIR: dataDir,
      GBA_COOPLINK_ADMIN_TOKEN: 'token-admin-1350',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch { /* arrancando */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    base, port,
    stop() {
      child.kill();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
async function api(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* sin JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

// 1. Render: query mal formada, upgrade doble barra y clientError
// responden 400 JSON local; copias idénticas.
test('proxy Render 400 JSON en query mala, upgrade // y clientError', async () => {
  const a = read('../deploy/render-proxy/server.mjs');
  const b = read('../deploy/gba-cooplink-proxy-repo/server.mjs');
  assert.equal(a, b, 'copia del repo idéntica, lista sin publicar');
  const port = 43521;
  const child = spawn(process.execPath, ['deploy/render-proxy/server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), PRIMARY: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const query = await rawRequest(port,
      'GET /api/health?x=% HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(query, /^HTTP\/1\.1 400 /);
    assert.match(query, /\{"error":"URI mal formada"\}/);
    const upgrade = await rawRequest(port,
      'GET //autoridad/api/rooms/ABC123/link HTTP/1.1\r\nHost: x\r\n'
      + 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    assert.match(upgrade, /^HTTP\/1\.1 400 /, 'upgrade doble barra 400 local');
    assert.match(upgrade, /URI mal formada/);
    // clientError de parseo: cabecera mal formada, Node no entrega
    // la petición al handler; debe responder 400 JSON, no cortar.
    const parse = await rawRequest(port,
      'GET /api/health HTTP/1.1\r\nHost: x\r\nCabecera Mala\r\n\r\n');
    assert.match(parse, /^HTTP\/1\.1 400 /, 'clientError responde 400');
    assert.match(parse, /\{"error":"URI mal formada"\}/);
  } finally {
    child.kill();
  }
  // Doc honesta del borde.
  const deployReadme = read('../deploy/README.md');
  assert.match(deployReadme, /borde de Render rechaza/);
  assert.match(deployReadme, /sin publicar en\s+GitHub/);
  assert.doesNotMatch(deployReadme,
    /usando\s+`CF-Connecting-IP` tras el túnel con `GBA_COOPLINK_TRUST_PROXY=1`/);
  assert.match(deployReadme, /Tras tunnl \*\*no\*\* se activa/);
});

// 5 + menores Node: //autoridad, OPTIONS, link sin upgrade, beta
// JSON, Range fin enorme recorta 206, migrate-user topes.
test('Node paridad: //autoridad 400, OPTIONS 204, link 400, beta JSON, Range BigInt', async () => {
  const server = await startNode(43522);
  try {
    const authority = await rawRequest(server.port,
      'GET //autoridad/api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(authority, /^HTTP\/1\.1 400 /);
    assert.match(authority, /URI mal formada/);
    const authorityUpgrade = await rawRequest(server.port,
      'GET //autoridad/api/rooms/ABC123/link HTTP/1.1\r\nHost: x\r\n'
      + 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    assert.match(authorityUpgrade, /^HTTP\/1\.1 400 /);

    const options = await fetch(`${server.base}/api/rooms`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), '*');
    assert.match(options.headers.get('access-control-allow-methods') || '', /PATCH/);

    const link = await api(server.base, '/api/rooms/ABC123/link');
    assert.equal(link.status, 400);
    assert.equal(link.json.error, 'Se espera un upgrade WebSocket.');

    const beta = await api(server.base, '/download/GBA-Cooplink-beta.apk');
    assert.equal(beta.status, 404);
    assert.deepEqual(beta.json, { error: 'Ruta no encontrada.' });

    // Range con fin >2^53: HEAD, sin leer cuerpo; 206 recortado.
    const version = await api(server.base, '/api/version');
    const range = await fetch(
      `${server.base}/download/GBA-Cooplink-${version.json.version}.apk`,
      { method: 'HEAD', headers: { range: 'bytes=0-99999999999999999999' } });
    assert.equal(range.status, 206, 'fin enorme recorta, no 416');
    const rangeMatch = /^bytes 0-(\d+)\/(\d+)$/
      .exec(range.headers.get('content-range') || '');
    assert.ok(rangeMatch, 'content-range recortado');
    assert.equal(Number(rangeMatch[1]), Number(rangeMatch[2]) - 1);
    const suffix = await fetch(
      `${server.base}/download/GBA-Cooplink-${version.json.version}.apk`,
      { method: 'HEAD', headers: { range: 'bytes=-99999999999999999999' } });
    assert.equal(suffix.status, 206, 'sufijo enorme desde el principio');
    assert.match(suffix.headers.get('content-range') || '', /^bytes 0-/);
    const beyond = await fetch(
      `${server.base}/download/GBA-Cooplink-${version.json.version}.apk`,
      { method: 'HEAD', headers: { range: 'bytes=99999999999999999999-' } });
    assert.equal(beyond.status, 416, 'inicio fuera sí es 416');
  } finally {
    server.stop();
  }
});

test('Node migrate-user respeta MAX_USERS y MAX_ROOMS', async () => {
  const server = await startNode(43523, {
    GBA_COOPLINK_MAX_USERS: '2',
    GBA_COOPLINK_MAX_ROOMS: '1',
  });
  try {
    const uno = await api(server.base, '/api/register', {
      method: 'POST',
      body: { username: 'uno1350', password: 'contrasena-larga-1' },
    });
    assert.equal(uno.status, 201);
    const room = await api(server.base, '/api/rooms', {
      method: 'POST', token: uno.json.token, body: { name: 'Sala 1350' },
    });
    assert.equal(room.status, 201);
    // Sala nueva al migrar pasaría MAX_ROOMS=1: 503 sin crear usuario.
    const migrateRoom = await api(server.base, '/api/admin/migrate-user', {
      method: 'POST',
      headers: { 'x-admin-token': 'token-admin-1350' },
      body: { username: 'migrado1350', room: { code: 'ZZZ999', name: 'Migrada' } },
    });
    assert.equal(migrateRoom.status, 503);
    assert.equal(migrateRoom.json.code, 'server-quota');
    // Sin sala sí migra (queda 1 hueco de usuario).
    const migrate = await api(server.base, '/api/admin/migrate-user', {
      method: 'POST',
      headers: { 'x-admin-token': 'token-admin-1350' },
      body: { username: 'migrado1350' },
    });
    assert.equal(migrate.status, 201);
    // Ahora MAX_USERS=2 lleno: otro migrar da 503.
    const migrateFull = await api(server.base, '/api/admin/migrate-user', {
      method: 'POST',
      headers: { 'x-admin-token': 'token-admin-1350' },
      body: { username: 'otro1350' },
    });
    assert.equal(migrateFull.status, 503);
    assert.equal(migrateFull.json.code, 'server-quota');
  } finally {
    server.stop();
  }
});

// 3. CF reserveAuthAttempt no crea entrada al rechazar.
test('CF reserveAuthAttempt poda y comprueba sin crear; crea solo al aceptar', () => {
  const start = cf.indexOf('async reserveAuthAttempt');
  const body = cf.slice(start, cf.indexOf('async releaseAuthAttempt', start));
  const pruneAt = body.indexOf('this.pruneAuthAttempts(now);');
  const rejectAt = body.indexOf('bucket.entry.count >= bucket.max');
  const createAt = body.indexOf('bucket.entry = { windowStart: now, count: 0 }');
  assert.ok(pruneAt >= 0 && rejectAt > pruneAt, 'poda antes de comprobar');
  assert.ok(createAt > rejectAt, 'crear entrada solo tras pasar el rechazo');
  assert.match(body, /Persistir la poda si cambió/);
});

// 4. CF cuota db:v1 antes de mutar en expulsar/unirse/PATCH/
// presencia/sesiones; migrate topes; Range/cache/presencia.
test('CF cuota antes de mutar y menores de servidor', () => {
  // Sesiones login/registro: delta neto y 503 cuota.
  assert.match(cf, /const delta = this\.jsonBytes\(\[\.\.\.kept, entry\]\)/);
  assert.match(cf, /error\.statusCode = 503;\s+error\.code = 'server-quota';/);
  assert.match(cf, /this\.db\.users = this\.db\.users\.filter\(\(item\) => item !== user\);/,
    'registro sin usuario a medias si la sesión da cuota');
  // Unirse / PATCH / expulsar / presencia con delta de objeto.
  const joinAt = cf.indexOf("pathname === '/api/rooms/join'");
  const joinBody = cf.slice(joinAt, cf.indexOf('const roomMatch', joinAt));
  assert.ok((joinBody.match(/coreQuotaAllowsObjectDelta\(room,nextRoom\)/g) || []).length >= 2,
    'unirse espectador y jugador comprueban cuota');
  const patchAt = cf.indexOf("method === 'PATCH' && !action");
  const patchBody = cf.slice(patchAt, cf.indexOf("action === '/save-history'", patchAt));
  assert.match(patchBody, /const nextRoom=\{\.\.\.room\};/);
  assert.ok(patchBody.indexOf('coreQuotaAllowsObjectDelta(room,nextRoom)')
    < patchBody.indexOf('Object.assign(room,nextRoom)'),
  'PATCH comprueba delta total antes de mutar');
  const expelAt = cf.indexOf("action==='/expel'");
  const expelBody = cf.slice(expelAt, cf.indexOf("action === '/save'", expelAt));
  assert.ok(expelBody.indexOf('coreQuotaAllowsObjectDelta(room,nextRoom)')
    < expelBody.indexOf('this.socketsFor(code,guestId)'),
  'expulsar comprueba cuota antes de cerrar sockets');
  const presenceAt = cf.indexOf("action === '/presence'");
  const presenceBody = cf.slice(presenceAt, cf.indexOf("method === 'DELETE'", presenceAt));
  assert.match(presenceBody, /const nextStats=\{\.\.\.room\};/);
  assert.ok(presenceBody.indexOf('coreQuotaAllowsObjectDelta(room,nextStats)')
    < presenceBody.indexOf('room.totalTogetherMs=nextStats.totalTogetherMs'),
  'presencia comprueba stats antes de mutar');
  // Migrate topes CF.
  assert.match(cf, /migrateWantsRoom && this\.db\.rooms\.length >= MAX_ROOMS/);
  assert.ok((cf.match(/this\.db\.users\.length >= MAX_USERS/g) || []).length >= 5);
  // Range BigInt + cache APK + presencia hibernación.
  assert.match(cf, /const startB = BigInt\(range\[1\]\);/);
  assert.match(nodeServer, /const startB = BigInt\(range\[1\]\);/);
  assert.match(cf, /let apkBytesCache = null;/);
  assert.match(cf, /const bytes = apkBytes\(\);/);
  assert.match(cf, /presenceLastSeen\(code, userId\)/);
  assert.match(cf, /lastSeen: this\.presenceLastSeen\(room\.code, id\)/);
  assert.match(cf, /attachment\.lastSeenAt \|\| 0\) >= 5000/);
});

// Docs atrasadas actualizadas.
test('docs servidor al día: salas 2-4, WebRTC, pausa, rutas Europa', () => {
  const readme = read('../README.md');
  assert.match(readme, /salas privadas de 2 a 4 jugadores más espectadores/);
  assert.match(readme, /deviceId` 0-3/);
  assert.doesNotMatch(readme, /Sin recuperación de contraseña ni guardados en la nube/);
  assert.doesNotMatch(readme, /105\/105/);
  const cfReadme = read('../cloudflare/README.md');
  assert.match(cfReadme, /Estado actual \(2026-12-20\)/);
  assert.match(cfReadme, /sin publicar/);
  assert.match(cfReadme, /migrate-user/);
  assert.match(cfReadme, /404 JSON/);
  const servidor = read('../docs/SERVIDOR.md');
  assert.match(servidor, /WebRTC directo \*\*sí está implementado\*\*/);
  assert.match(servidor, /\| `pausa` \| ¿Pausamos un momento\? \|/);
  assert.match(servidor, /hasta 4 sockets del mismo jugador\/sala/);
  assert.match(servidor, /Pausa sincronizada:/);
  const ruta = read('../deploy/RUTA-PERMANENTE.md');
  assert.match(ruta, /yurieg98-gba-cooplink-proxy-1\.onrender\.com/);
  assert.match(ruta, /Render Europa \(Frankfurt\)/);
  assert.match(ruta, /respaldo dormido/);
});
