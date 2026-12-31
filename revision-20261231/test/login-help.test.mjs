// Ayuda de acceso (misma 1.1.0): ojo ver/ocultar contraseña, motivos
// claros al fallar el login/recuperación y restablecimiento por el dueño
// para cuentas viejas sin código de recuperación.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 43175;
const base = `http://127.0.0.1:${port}`;
const ADMIN = 'token-admin-de-prueba-no-usar-en-produccion';
let child;
let dataDir;
const viejoId = randomUUID();

async function request(path, { token, admin, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(admin ? { 'x-admin-token': admin } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}
const post = (path, body, extra) => request(path, { method: 'POST', body: JSON.stringify(body), ...extra });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-login-'));
  const salt = 'b'.repeat(32);
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [{
      id: viejoId, username: 'viejo', displayName: 'Viejo', salt,
      passwordHash: scryptSync('clave-vieja-123', salt, 64).toString('hex'),
      createdAt: Date.now(),
      // sin recoverySalt/recoveryHash: cuenta anterior a la función
    }],
    sessions: [],
    rooms: [{
      code: 'ABC234', name: 'Sala de siempre', ownerId: viejoId,
      memberIds: [viejoId], together: true, createdAt: Date.now(),
    }],
    saves: [],
  }));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      GBA_COOPLINK_DATA_DIR: dataDir, GBA_COOPLINK_ADMIN_TOKEN: ADMIN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(base);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('El servidor de prueba no arrancó.');
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('ojo para ver/ocultar en todos los campos de contraseña', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const passwordInputs = html.match(/type="password"/g) || [];
  assert.ok(passwordInputs.length >= 5, 'hay campos de contraseña que cubrir');
  assert.match(app, /enhancePasswordFields/);
  assert.match(app, /querySelectorAll\('input\[type="password"\]'\)/);
  assert.match(app, /Ver la contraseña/);
  assert.match(app, /Ocultar la contraseña/);
  assert.match(css, /\.password-eye/);
  assert.match(html, /¿No tienes código de recuperación\?/);
  assert.match(html, /No crees una cuenta nueva/);
});

test('login: motivo claro y tolerancia a mayúsculas/espacios', async () => {
  const noUser = await post('/api/login', { username: 'nadie', password: 'lo-que-sea-123' });
  assert.equal(noUser.status, 401);
  assert.equal(noUser.body.code, 'USER_NOT_FOUND');
  assert.match(noUser.body.error, /no existe en este servidor/);

  const bad = await post('/api/login', { username: 'viejo', password: 'no-es-esta-123' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.code, 'BAD_PASSWORD');
  assert.match(bad.body.error, /contraseña no es correcta/);

  // Usuario con mayúsculas y espacios, contraseña con espacio final del teclado.
  const ok = await post('/api/login', { username: '  VIEJO ', password: 'clave-vieja-123 ' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.username, 'viejo');
  assert.equal(ok.body.user.hasRecoveryCode, false);
});

test('recuperación: sin código se explica, no se deja tirado', async () => {
  const noUser = await post('/api/recover', {
    username: 'nadie', recoveryCode: 'XXXX-XXXX-XXXX-XXXX', newPassword: 'nueva-clave-123',
  });
  assert.equal(noUser.body.code, 'USER_NOT_FOUND');

  const noCode = await post('/api/recover', {
    username: 'viejo', recoveryCode: 'XXXX-XXXX-XXXX-XXXX', newPassword: 'nueva-clave-123',
  });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.body.code, 'NO_RECOVERY_CODE');
  assert.match(noCode.body.error, /pide a Muse que te restablezca/);
  assert.match(noCode.body.error, /No pierdes tu cuenta, tus salas ni tus partidas/);
});

test('restablecimiento del dueño: sin token no, con token sí y conserva la sala', async () => {
  const sinToken = await post('/api/admin/reset-password', {
    username: 'viejo', newPassword: 'clave-restablecida-1',
  });
  assert.equal(sinToken.status, 403);

  const malToken = await post('/api/admin/reset-password', {
    username: 'viejo', newPassword: 'clave-restablecida-1',
  }, { admin: 'token-equivocado' });
  assert.equal(malToken.status, 403);

  const noUser = await post('/api/admin/reset-password', {
    username: 'nadie', newPassword: 'clave-restablecida-1',
  }, { admin: ADMIN });
  assert.equal(noUser.status, 404);
  assert.equal(noUser.body.code, 'USER_NOT_FOUND');

  const ok = await post('/api/admin/reset-password', {
    username: 'Viejo', newPassword: 'clave-restablecida-1',
  }, { admin: ADMIN });
  assert.equal(ok.status, 200);
  assert.match(ok.body.recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);

  // La contraseña vieja ya no vale; la nueva sí, y la sala sigue ahí.
  const oldLogin = await post('/api/login', { username: 'viejo', password: 'clave-vieja-123' });
  assert.equal(oldLogin.body.code, 'BAD_PASSWORD');
  const login = await post('/api/login', { username: 'viejo', password: 'clave-restablecida-1' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.hasRecoveryCode, true);
  const me = await request('/api/me', { token: login.body.token });
  assert.equal(me.body.rooms.length, 1);
  assert.equal(me.body.rooms[0].code, 'ABC234');

  // Y el código nuevo sirve para recuperar otra vez.
  const wrongCode = await post('/api/recover', {
    username: 'viejo', recoveryCode: 'AAAA-AAAA-AAAA-AAAA', newPassword: 'otra-clave-12345',
  });
  assert.equal(wrongCode.body.code, 'BAD_RECOVERY_CODE');
  const recovered = await post('/api/recover', {
    username: 'viejo', recoveryCode: ok.body.recoveryCode, newPassword: 'otra-clave-12345',
  });
  assert.equal(recovered.status, 200);
  const relogin = await post('/api/login', { username: 'viejo', password: 'otra-clave-12345' });
  assert.equal(relogin.status, 200);
});

test('dueño: ver salas, generar código sin tocar contraseña y borrar sala repetida', async () => {
  const inspect = await post('/api/admin/inspect', { username: 'viejo' }, { admin: ADMIN });
  assert.equal(inspect.status, 200);
  assert.equal(inspect.body.rooms.length, 1);
  assert.equal(inspect.body.rooms[0].code, 'ABC234');

  const login = await post('/api/login', { username: 'viejo', password: 'otra-clave-12345' });
  assert.equal(login.status, 200);
  const gen = await post('/api/admin/recovery-code', { username: 'viejo' }, { admin: ADMIN });
  assert.equal(gen.status, 200);
  assert.match(gen.body.recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  // Ni la contraseña ni la sesión se tocan al generar el código.
  assert.equal((await request('/api/me', { token: login.body.token })).status, 200);
  assert.equal((await post('/api/login', { username: 'viejo', password: 'otra-clave-12345' })).status, 200);

  const wrongRoom = await post('/api/admin/delete-room',
    { username: 'viejo', roomCode: 'ZZZ999' }, { admin: ADMIN });
  assert.equal(wrongRoom.status, 404);
  const del = await post('/api/admin/delete-room',
    { username: 'viejo', roomCode: 'ABC234' }, { admin: ADMIN });
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, 'ABC234');
  const after = await post('/api/admin/inspect', { username: 'viejo' }, { admin: ADMIN });
  assert.equal(after.body.rooms.length, 0);
});

test('aspecto: tema y acento se guardan; icono nuevo en la app', async () => {
  const { THEMES, sanitizeSettings, themeById } = await import('../public/settings.mjs');
  assert.deepEqual(THEMES.map((t) => t.id),
    ['vino', 'rojo', 'grafito', 'ciruela', 'verde', 'azul', 'claro']);
  assert.equal(themeById('verde').name, 'Verde oscuro');
  const clean = sanitizeSettings({ theme: 'azul', accentCustom: '#12AB34', appIcon: 'rojo' });
  assert.equal(clean.theme, 'azul');
  assert.equal(clean.accentCustom, '#12ab34');
  assert.equal(clean.appIcon, 'rojo');
  assert.equal(sanitizeSettings({ theme: 'inventado', accentCustom: 'rojo' }).theme, 'vino');
  assert.equal(sanitizeSettings({ accentCustom: 'rojo' }).accentCustom, '');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /<h3>Aspecto<\/h3>/);
  assert.match(html, /id="themeColors"/);
  assert.match(html, /id="setAccentCustom" type="color"/);
  assert.match(html, /data-icon="grafito"/);
  assert.match(app, /applyTheme/);
  assert.match(app, /setAppIcon/);
  const manifest = readFileSync(
    new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  for (const alias of ['.IconVino', '.IconRojo', '.IconGrafito']) {
    assert.ok(manifest.includes(`android:name="${alias}"`), alias);
  }
});

test('dueño: migrar cuenta antigua conservando id y sala', async () => {
  const userId = randomUUID();
  const mig = await post('/api/admin/migrate-user', {
    username: 'migrado', displayName: 'Migrado', userId,
    room: { code: 'MIG123', name: 'Sala migrada', together: true, createdAt: 123 },
  }, { admin: ADMIN });
  assert.equal(mig.status, 201);
  assert.equal(mig.body.userId, userId);
  assert.equal(mig.body.room, 'MIG123');
  assert.match(mig.body.recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  const again = await post('/api/admin/migrate-user', { username: 'migrado' }, { admin: ADMIN });
  assert.equal(again.status, 409);
  // Con el código pone su contraseña y entra; la sala sigue.
  const rec = await post('/api/recover', {
    username: 'migrado', recoveryCode: mig.body.recoveryCode, newPassword: 'clave-migrado-1',
  });
  assert.equal(rec.status, 200);
  const login = await post('/api/login', { username: 'migrado', password: 'clave-migrado-1' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.id, userId);
  const me = await request('/api/me', { token: login.body.token });
  assert.deepEqual(me.body.rooms.map((r) => r.code), ['MIG123']);
});
