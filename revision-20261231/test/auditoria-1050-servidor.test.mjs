// Auditoría 1050 (servidor): cambiar el código echa a los espectadores
// (fuera de spectatorIds, sockets cerrados, aviso sin código nuevo),
// rate-limit autenticado (change-password, recovery-code, report y
// admin/*), ajustes obsoletos con 409 y PATCH de sala saneado
// (goal/note con cleanText, config grande con 413 sin aplicar el resto).
// Node se prueba de verdad contra procesos reales. Cloudflare no tiene
// harness local en este repo (el Worker importa 'cloudflare:workers'):
// para CF son tests estáticos de código, igual que en auditoria-1045,
// y la paridad se apoya en que Node sí ejecuta el mismo comportamiento.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8');

const port = 43250;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;

async function request(path, { token, headers, baseUrl = base, ...options } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
}
const post = (path, body, token, extra = {}) => request(path, {
  method: 'POST', token, body: JSON.stringify(body), ...extra,
});
const register = async (username, extra = {}) => {
  const res = await post('/api/register',
    { username, displayName: username, password: 'clave-de-prueba' }, null, extra);
  assert.equal(res.status, 201, `registro ${username}`);
  return { token: res.body.token, id: res.body.user.id, recoveryCode: res.body.recoveryCode };
};

async function startNode(env, dataDirPath, nodePort) {
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(nodePort), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDirPath, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${nodePort}/api/health`);
      if (response.ok) return proc;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-1050-'));
  child = await startNode({}, dataDir, port);
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Cliente WebSocket real (global de Node) con token por subprotocolo,
// como la app en el navegador.
function connectWs(code, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`,
    ['gba-cooplink-v1', token]);
  const client = { ws, messages: [], closeCode: null };
  client.closed = new Promise((resolve) => {
    ws.addEventListener('close', (event) => { client.closeCode = event.code; resolve(event.code); });
  });
  ws.addEventListener('message', (event) => {
    try { client.messages.push(JSON.parse(event.data)); } catch {}
  });
  client.waitFor = async (type) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const found = client.messages.find((m) => m.type === type);
      if (found) return found;
      await sleep(100);
    }
    throw new Error(`Tiempo agotado esperando ${type}`);
  };
  return client;
}

// --- 1) Cambiar código: espectadores fuera, sin código nuevo ---------------
test('cambiar código: espectador fuera de la sala, aviso sin código, socket cerrado; jugador con código', async () => {
  const owner = await register('dueno1050');
  const guest = await register('jugador1050');
  const spec = await register('especta1050');
  const specSinSocket = await register('especta2_1050');
  const code = (await post('/api/rooms', { name: 'Código', maxPlayers: 4 }, owner.token)).body.room.code;
  assert.equal((await post('/api/rooms/join', { code }, guest.token)).status, 200);
  assert.equal((await post('/api/rooms/join', { code, spectator: true }, spec.token)).status, 200);
  assert.equal((await post('/api/rooms/join', { code, spectator: true }, specSinSocket.token)).status, 200);

  const guestWs = connectWs(code, guest.token);
  const specWs = connectWs(code, spec.token);
  await guestWs.waitFor('welcome');
  await specWs.waitFor('welcome');

  const changed = await post(`/api/rooms/${code}/change-code`, {}, owner.token);
  assert.equal(changed.status, 200);
  const newCode = changed.body.room.code;
  assert.notEqual(newCode, code);
  assert.deepEqual(changed.body.room.spectators, [], 'sin espectadores tras cambiar el código');

  // Jugador miembro: aviso CON el código nuevo.
  const guestNotice = await guestWs.waitFor('room-code-changed');
  assert.equal(guestNotice.roomCode, newCode);
  // Espectador: mismo aviso pero SIN código nuevo por ningún campo.
  const specNotice = await specWs.waitFor('room-code-changed');
  assert.equal('roomCode' in specNotice, false, 'el aviso al espectador no lleva roomCode');
  assert.equal(JSON.stringify(specNotice).includes(newCode), false,
    'el código nuevo no aparece en el aviso al espectador');
  // Sockets del código viejo cerrados, espectador incluido.
  assert.equal(await Promise.race([specWs.closed, sleep(3000).then(() => null)]), 1001);
  assert.equal(await Promise.race([guestWs.closed, sleep(3000).then(() => null)]), 1001);

  // /api/me ya no enseña la sala a los espectadores (ni código nuevo ni viejo).
  for (const spectator of [spec, specSinSocket]) {
    const me = await request('/api/me', { token: spectator.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.rooms.some((r) => r.code === newCode || r.code === code), false,
      'el espectador ya no ve la sala en /api/me');
  }
  // El jugador sí la sigue viendo, con el código nuevo.
  const guestMe = await request('/api/me', { token: guest.token });
  assert.deepEqual(guestMe.body.rooms.map((r) => r.code), [newCode]);
  // Y el espectador no puede entrar a verla con el código nuevo sin unirse,
  // ni con el viejo (ya no existe). Si el dueño le da el nuevo, puede
  // volver a unirse como espectador: no queda vetado.
  assert.equal((await request(`/api/rooms/${newCode}`, { token: spec.token })).status, 403);
  assert.equal((await post('/api/rooms/join', { code }, spec.token)).status, 404);
  assert.equal((await post('/api/rooms/join', { code: newCode, spectator: true }, spec.token)).status, 200);
});

// --- 3) Ajustes obsoletos: 409 con los vigentes ----------------------------
test('settings obsoleto: 409 con ajustes actuales; sin fecha y sin nada guardado vale', async () => {
  const user = await register('ajustes1050');
  const put = (body) => request('/api/settings', {
    method: 'PUT', token: user.token, body: JSON.stringify(body),
  });

  // Sin updatedAt y sin nada guardado: sigue valiendo.
  const first = await put({ settings: { speed: 2 }, color: '#111111' });
  assert.equal(first.status, 200);
  assert.equal(first.body.settings.speed, 2);

  // Sin updatedAt habiendo guardado: 409, no 200 silencioso, y no pisa
  // ni ajustes ni color; el cuerpo trae los vigentes.
  const sinFecha = await put({ settings: { speed: 1 }, color: '#222222' });
  assert.equal(sinFecha.status, 409);
  assert.match(sinFecha.body.error, /más nuevos/);
  assert.equal(sinFecha.body.settings.speed, 2);
  assert.equal(sinFecha.body.color, '#111111');

  // Con fecha (clientes actuales) manda sobre lo guardado sin fecha.
  const dated = await put({ settings: { speed: 4, updatedAt: 2000 }, color: '#333333' });
  assert.equal(dated.status, 200);
  assert.equal(dated.body.settings.speed, 4);

  // Fecha menor: 409 con los vigentes.
  const stale = await put({ settings: { speed: 1, updatedAt: 1000 }, color: '#222222' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.settings.speed, 4);
  assert.equal(stale.body.settings.updatedAt, 2000);
  assert.equal(stale.body.color, '#333333');

  // Misma fecha no es obsoleto (reenvío idempotente) y solo color vale.
  assert.equal((await put({ settings: { speed: 3, updatedAt: 2000 } })).status, 200);
  const colorOnly = await put({ color: '#444444' });
  assert.equal(colorOnly.status, 200);
  assert.equal(colorOnly.body.settings.speed, 3);
  assert.equal(colorOnly.body.color, '#444444');

  const got = await request('/api/settings', { token: user.token });
  assert.equal(got.body.settings.speed, 3);
  assert.equal(got.body.color, '#444444');
});

// --- 4) PATCH sala: cleanText y config grande -------------------------------
test('PATCH sala: goal/note objeto quedan vacíos; config grande 413 sin aplicar el resto', async () => {
  const owner = await register('parche1050');
  const code = (await post('/api/rooms', { name: 'Parche', maxPlayers: 2 }, owner.token)).body.room.code;
  const patch = (body) => request(`/api/rooms/${code}`, {
    method: 'PATCH', token: owner.token, body: JSON.stringify(body),
  });

  const ok = await patch({ name: 'Nombre bueno', goal: '  Meta buena  ', note: ' Nota buena ', config: { ok: true } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.room.goal, 'Meta buena');
  assert.equal(ok.body.room.note, 'Nota buena');

  // Objetos/listas/números: texto vacío, nunca «[object Object]».
  const objetos = await patch({ goal: { evil: 1 }, note: ['x'] });
  assert.equal(objetos.status, 200);
  assert.equal(objetos.body.room.goal, '');
  assert.equal(objetos.body.room.note, '');
  const numeros = await patch({ goal: 123, note: true });
  assert.equal(numeros.body.room.goal, '');
  assert.equal(numeros.body.room.note, '');

  await patch({ goal: 'Meta buena', note: 'Nota buena' });
  // Config demasiado grande: 413 y NO se aplica nada del resto.
  const huge = await patch({
    name: 'No debe aplicar', goal: 'No', note: 'No', together: true, maxPlayers: 4,
    config: { blob: 'x'.repeat(6000) },
  });
  assert.equal(huge.status, 413);
  assert.match(huge.body.error, /demasiado grande/);
  const view = (await request(`/api/rooms/${code}`, { token: owner.token })).body.room;
  assert.equal(view.name, 'Nombre bueno');
  assert.equal(view.goal, 'Meta buena');
  assert.equal(view.note, 'Nota buena');
  assert.deepEqual(view.config, { ok: true });
  assert.equal(view.together, false);
  assert.equal(view.maxPlayers, 2);

  // Borde exacto: JSON de config de 4999 vale, de 5000 ya es 413.
  const justo = await patch({ config: { blob: 'x'.repeat(4988) } });
  assert.equal(justo.status, 200);
  const pasado = await patch({ name: 'Tampoco', config: { blob: 'x'.repeat(4989) } });
  assert.equal(pasado.status, 413);
  const view2 = (await request(`/api/rooms/${code}`, { token: owner.token })).body.room;
  assert.equal(view2.name, 'Nombre bueno');
  assert.equal(view2.config.blob.length, 4988);
});

// --- 2) Rate limit: report (10/10 min) en el servidor principal ------------
test('report: 10 informes valen, el 11 es 429 en español; otro usuario no queda bloqueado', async () => {
  const user = await register('informe1050');
  for (let i = 0; i < 10; i++) {
    const res = await post('/api/report', { text: `Problema ${i}` }, user.token);
    assert.equal(res.status, 201, `informe ${i}`);
  }
  const eleventh = await post('/api/report', { text: 'Uno más' }, user.token);
  assert.equal(eleventh.status, 429);
  assert.match(eleventh.body.error, /Demasiados intentos\. Espera unos minutos/);
  assert.ok(Number(eleventh.headers.get('retry-after')) > 0, 'retry-after presente');
  // Por usuario+IP: otro usuario desde la misma IP sigue pudiendo.
  const other = await register('informe2_1050');
  assert.equal((await post('/api/report', { text: 'El mío sí' }, other.token)).status, 201);
});

// --- 2) Rate limit: contraseña/código/admin (como auth) --------------------
// Servidor aparte con el máximo de auth bajado a 3 (misma variable que
// usa 1045): contraseña, código y admin comparten ese máximo (20 en
// producción), así se prueba el corte sin 21 scrypt por ruta.
test('change-password, recovery-code y admin: fallos acotados como auth, aciertos no cuentan', async () => {
  const dir2 = mkdtempSync(join(tmpdir(), 'gba-cooplink-1050-rate-'));
  const base2 = 'http://127.0.0.1:43251';
  const proc = await startNode(
    { GBA_COOPLINK_AUTH_RATE_MAX: '3', GBA_COOPLINK_ADMIN_TOKEN: 'token-admin-1050' },
    dir2, 43251);
  const call = (path, body, token, headers) => post(path, body, token, { baseUrl: base2, headers });
  try {
    const user = await register('limite1050', { baseUrl: base2 });
    const other = await register('limite2_1050', { baseUrl: base2 });

    // Admin con token bueno no cuenta: 4 aciertos con máximo 3 valen.
    for (let i = 0; i < 4; i++) {
      assert.equal((await call('/api/admin/users', {}, null,
        { 'x-admin-token': 'token-admin-1050' })).status, 200, `admin bueno ${i}`);
    }

    // change-password: 3 fallos 401, el 4º ya es 429 aunque acierte,
    // y la contraseña no ha cambiado.
    for (let i = 0; i < 3; i++) {
      assert.equal((await call('/api/change-password',
        { currentPassword: 'incorrecta', newPassword: 'clave-nueva-1050' }, user.token)).status, 401);
    }
    const blockedChange = await call('/api/change-password',
      { currentPassword: 'clave-de-prueba', newPassword: 'clave-nueva-1050' }, user.token);
    assert.equal(blockedChange.status, 429);
    assert.match(blockedChange.body.error, /Demasiados intentos\. Espera unos minutos/);
    assert.ok(Number(blockedChange.headers.get('retry-after')) > 0);
    assert.equal((await call('/api/login',
      { username: 'limite1050', password: 'clave-de-prueba' })).status, 200,
    'la contraseña sigue siendo la de antes');

    // recovery-code tiene su propio cubo: otros 3 fallos y al 4º 429
    // aunque la contraseña sea la buena.
    for (let i = 0; i < 3; i++) {
      assert.equal((await call('/api/recovery-code',
        { password: 'incorrecta' }, user.token)).status, 401);
    }
    const blockedCode = await call('/api/recovery-code',
      { password: 'clave-de-prueba' }, user.token);
    assert.equal(blockedCode.status, 429);
    assert.match(blockedCode.body.error, /Demasiados intentos/);

    // Por usuario+IP: el otro usuario, misma IP, no está bloqueado.
    // Y acertar no cuenta: regenera el código 4 veces con máximo 3.
    for (let i = 0; i < 4; i++) {
      assert.equal((await call('/api/recovery-code',
        { password: 'clave-de-prueba' }, other.token)).status, 200, `código bueno ${i}`);
    }
    // Contraseña actual buena con nueva inválida tampoco cuenta como fallo.
    for (let i = 0; i < 4; i++) {
      assert.equal((await call('/api/change-password',
        { currentPassword: 'clave-de-prueba', newPassword: 'corta' }, other.token)).status, 400);
    }
    assert.equal((await call('/api/change-password',
      { currentPassword: 'clave-de-prueba', newPassword: 'clave-nueva-1050' }, other.token)).status, 200);

    // Admin por IP: 3 tokens malos 403 y el 4º, aunque sea el bueno, 429.
    for (let i = 0; i < 3; i++) {
      assert.equal((await call('/api/admin/users', {}, null,
        { 'x-admin-token': 'token-malo' })).status, 403);
    }
    const blockedAdmin = await call('/api/admin/users', {}, null,
      { 'x-admin-token': 'token-admin-1050' });
    assert.equal(blockedAdmin.status, 429);
    assert.match(blockedAdmin.body.error, /Demasiados intentos\. Espera unos minutos/);
    assert.ok(Number(blockedAdmin.headers.get('retry-after')) > 0);
  } finally {
    proc.kill();
    rmSync(dir2, { recursive: true, force: true });
  }
});

// --- Cloudflare: estático (sin harness local) + paridad ---------------------
test('Cloudflare (estático): espectadores fuera, límites, 409 y PATCH como en Node', () => {
  const cf = read('cloudflare/src/index.js');
  const node = read('server.mjs');
  for (const src of [cf, node]) {
    // 1) Espectadores fuera al cambiar el código; aviso sin código a
    // ellos y con código a miembros jugadores.
    assert.match(src, /room\.spectatorIds\s*=\s*\[\]/);
    assert.match(src, /type: ?'room-code-changed', ?roomCode:/);
    assert.match(src, /type: ?'room-code-changed' ?\}/);
    // 2) Constantes: auth/contraseña/código/admin 20, report 10.
    assert.match(src, /REPORT_RATE_MAX = 10/);
    assert.match(src, /Demasiados intentos\. Espera unos minutos y vuelve a intentarlo\./);
    // 3) Settings obsoleto: misma definición y 409 con los vigentes.
    assert.match(src, /hasStoredSettings/);
    assert.match(src, /incomingUpdatedAt < storedUpdatedAt \|\| !incomingUpdatedAt/);
    assert.match(src, /Hay ajustes más nuevos guardados en tu cuenta/);
    // 4) PATCH: cleanText en goal/note, nada de String(...) y 413 de
    // config validado antes de tocar la sala.
    assert.match(src, /cleanText\(body\.goal, ?160\)/);
    assert.match(src, /cleanText\(body\.note, ?240\)/);
    assert.equal(src.includes('String(body.goal'), false);
    assert.equal(src.includes('String(body.note'), false);
    assert.match(src, /JSON\.stringify\(body\.config\)\?\.\length>=5000/);
    assert.match(src, /Esa configuración de sala es demasiado grande/);
    const configCheck = src.indexOf('body.config!==undefined');
    // Node aplica sobre room y CF (sello 1350) construye nextRoom
    // y solo asigna tras la cuota: en los dos, config se valida
    // antes de tocar el nombre.
    assert.ok(configCheck > 0 && configCheck < src.indexOf('name = cleanText(body.name'),
      'config se valida antes de aplicar el resto del PATCH');
  }
  assert.match(node, /GBA_COOPLINK_AUTH_RATE_MAX', 20/);
  assert.match(cf, /AUTH_RATE_MAX = 20/);
  // Aviso al espectador sin roomCode, literal en los dos.
  assert.match(node, /sendControl\(conn, \{ type: 'room-code-changed' \}\)/);
  assert.match(cf, /sendControl\(ws,\{type:'room-code-changed'\}\)/);
  assert.match(node, /!conn\.spectator&&room\.memberIds\.includes\(conn\.user\.id\)/);
  assert.match(cf, /!ws\.deserializeAttachment\(\)\?\.spectator&&!ws\.deserializeAttachment\(\)\?\.replaced/);

  // 2) Cubos por ruta, usuario+IP (admin solo IP), en los dos.
  for (const scope of ['change-password', 'recovery-code']) {
    assert.match(node, new RegExp(`rateLimitRetryAfter\\(req, user\\.id, AUTH_RATE_MAX, '${scope}'\\)`));
    assert.match(node, new RegExp(`recordRateAttempt\\(req, user\\.id, '${scope}'\\)`));
    assert.match(cf, new RegExp(`reserveAuthAttempt\\(request, user\\.id, AUTH_RATE_MAX, '${scope}'\\)`));
    // En CF se reserva antes de verificar y se libera al acertar:
    // en neto solo cuentan los fallos, como en Node.
    assert.match(cf, new RegExp(`releaseAuthAttempt\\(request, user\\.id, '${scope}'\\)`));
  }
  assert.match(node, /rateLimitRetryAfter\(req, user\.id, REPORT_RATE_MAX, 'report'\)/);
  assert.match(node, /recordRateAttempt\(req, user\.id, 'report'\)/);
  assert.match(cf, /reserveAuthAttempt\(request, user\.id, REPORT_RATE_MAX, 'report'\)/);
  assert.match(node, /rateLimitRetryAfter\(req, '', AUTH_RATE_MAX, 'admin'\)/);
  assert.match(node, /recordRateAttempt\(req, '', 'admin'\)/);
  assert.match(cf, /reserveAuthAttempt\(request, '', AUTH_RATE_MAX, 'admin'\)/);
  assert.match(cf, /releaseAuthAttempt\(request, '', 'admin'\)/);
  // La clave lleva IP y ámbito en los dos (auth conserva su clave).
  assert.match(node, /`\$\{scope\}:\$\{clientIp\(req\)\}:\$\{cleanIdentity\}`/); // identidad recortada (1137)
  assert.match(cf, /`\$\{scope\}:\$\{ip\}:\$\{identity\}`/);
  // En CF la reserva va antes de verificar contraseña/token.
  const reserveChange = cf.indexOf("reserveAuthAttempt(request, user.id, AUTH_RATE_MAX, 'change-password')");
  assert.ok(reserveChange > 0
    && reserveChange < cf.indexOf('verifyPassword(String(body.currentPassword'),
  'change-password CF reserva antes de verificar');
  const reserveAdmin = cf.indexOf("reserveAuthAttempt(request, '', AUTH_RATE_MAX, 'admin')");
  assert.ok(reserveAdmin > 0
    && reserveAdmin < cf.indexOf("verifyAdminToken(request.headers.get('x-admin-token')", reserveAdmin),
  'admin CF reserva antes de verificar el token');
});
