// Copia completa actual+anterior en Cloudflare local (wrangler dev
// --local, sin cuenta): rotación, restauración de la anterior y dos
// PUT simultáneos de la misma cuenta (candado por cuenta, revisión
// ChatGPT 2027-01-01). La corrupción de trozos se verifica en Node
// y por fuente; aquí el almacenamiento del DO no se toca desde fuera.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 18790;
const base = `http://127.0.0.1:${port}`;
let child;
let persistDir;
let token;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const copia = (marca) => ({
  version: 1,
  roomCode: 'ABC234',
  gameHash: 'huella-quetzal',
  gameName: 'Pokémon Quetzal.gba',
  configuracion: { version: 1, settings: { marca } },
  save: { data: b64(new Uint8Array(32768).fill(marca)) },
  states: [],
  coopState: null,
});
async function request(path, { auth, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}
const put = (body) => request('/api/me/backup', {
  method: 'PUT', auth: token, body: JSON.stringify(body),
});

before(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-cf-copia-'));
  child = spawn(join(new URL('..', import.meta.url).pathname, 'node_modules', '.bin', 'wrangler'),
    ['dev', '--local', '--port', String(port),
      '--persist-to', persistDir, '--inspector-port', '19290',
      '--show-interactive-dev-session=false'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(`wrangler dev murió:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (attempt === 149) throw new Error(`wrangler dev no arrancó:\n${output}`);
  }
  const registro = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'yurieg98', password: 'clave-yuri-123' }),
  });
  assert.equal(registro.status, 201, JSON.stringify(registro.body));
  token = registro.body.token;
});

after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  }
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

test('Cloudflare: subir, rotar y restaurar la anterior', async () => {
  assert.equal((await put(copia(7))).status, 200);
  const segunda = await put(copia(8));
  assert.equal(segunda.status, 200);
  assert.ok(segunda.body.previous.updatedAt > 0);
  // La huella es interna: no sale en metadatos.
  assert.equal(segunda.body.backup.digest, undefined);
  assert.equal(segunda.body.previous.digest, undefined);
  const actual = await request('/api/me/backup', { auth: token });
  assert.equal(actual.body.backup.configuracion.settings.marca, 8);
  const anterior = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, 7);
  const meta = await request('/api/me/backup?meta=1', { auth: token });
  assert.equal(meta.body.backup.digest, undefined);
  assert.equal(meta.body.previous.digest, undefined);
});

test('Cloudflare: dos PUT simultáneos, actual y anterior íntegras', async () => {
  const [a, b] = await Promise.all([put(copia(10)), put(copia(11))]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const actual = await request('/api/me/backup', { auth: token });
  const anterior = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(actual.status, 200);
  assert.equal(anterior.status, 200);
  const marcas = [
    actual.body.backup.configuracion.settings.marca,
    anterior.body.backup.configuracion.settings.marca,
  ].sort((x, y) => x - y);
  assert.deepEqual(marcas, [10, 11]);
  assert.equal(Buffer.from(actual.body.backup.save.data, 'base64').length, 32768);
  assert.equal(Buffer.from(anterior.body.backup.save.data, 'base64').length, 32768);
});
