// Copia completa actual+anterior en Cloudflare local (wrangler dev
// --local, sin cuenta): rotación, restauración de la anterior, dos
// PUT simultáneos de la misma cuenta (candado por cuenta, revisión
// ChatGPT 2027-01-01) y corrupción en ejecución (m369): se para
// wrangler, se toca el almacenamiento local del Durable Object en
// el directorio temporal de persistencia (sqlite de miniflare, sin
// datos reales) y se rearranca contra el mismo directorio.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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

async function startWrangler() {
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
      if (response.ok) return;
    } catch {}
    if (child.exitCode !== null) throw new Error(`wrangler dev murió:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (attempt === 149) throw new Error(`wrangler dev no arrancó:\n${output}`);
  }
}

async function stopWrangler() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
  child = null;
}

before(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-cf-copia-'));
  await startWrangler();
  const registro = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'yurieg98', password: 'clave-yuri-123' }),
  });
  assert.equal(registro.status, 201, JSON.stringify(registro.body));
  token = registro.body.token;
});

after(async () => {
  await stopWrangler();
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

// --- Corrupción en ejecución (m369) ---
// Miniflare guarda el almacenamiento del DO en un sqlite dentro de
// persistDir/v3/do/<clase>/<id>.sqlite, tabla _cf_KV, con los
// valores en serialización V8 (cabecera FF 0F; cadenas como
// 22 <longitud> <utf8>; objetos como 6F pares… 7B <nº pares>).
// Con wrangler parado se edita ese archivo temporal y se rearranca:
// es el mismo camino de lectura que en producción, sin datos reales.
// Si el formato interno cambiara, las aserciones de patrón fallan en
// voz alta en vez de dar la corrupción por probada sin probarla.
const DIGEST_PAIR = Buffer.concat([
  Buffer.from([0x22, 0x06]), Buffer.from('digest'), Buffer.from([0x22, 0x40]),
]);

function doDatabasePath() {
  const doDir = join(persistDir, 'v3', 'do');
  const found = [];
  for (const cls of readdirSync(doDir)) {
    for (const file of readdirSync(join(doDir, cls))) {
      if (file.endsWith('.sqlite') && file !== 'metadata.sqlite') {
        found.push(join(doDir, cls, file));
      }
    }
  }
  assert.equal(found.length, 1, `sqlite del DO: ${found.join(', ')}`);
  return found[0];
}

// Abre el sqlite del DO (wrangler parado), deja que `edit` toque las
// filas backup:* y guarda los cambios. Devuelve false si este Node
// no trae node:sqlite (llegó en 22.5; el servidor vale desde 20).
async function editDoStorage(edit) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch { return false; }
  const db = new DatabaseSync(doDatabasePath());
  try {
    const rows = db.prepare(
      "SELECT key, value FROM _cf_KV WHERE key LIKE 'backup:%'").all()
      .map((row) => ({ key: row.key, value: Buffer.from(row.value) }));
    const meta = rows.find((row) => row.key.endsWith(':meta'));
    assert.ok(meta, 'sin meta de copia en el DO local');
    assert.equal(meta.value[0], 0xff, 'formato interno del DO cambiado');
    const update = db.prepare('UPDATE _cf_KV SET value = ? WHERE key = ?');
    edit({
      rows,
      meta,
      save: (key, value) => update.run(value, key),
    });
  } finally {
    db.close();
  }
  return true;
}

// Generación de la actual: primera «generation» del meta nuevo.
function currentGeneration(metaValue) {
  const at = metaValue.indexOf('generation');
  assert.ok(at > 0 && metaValue[at + 10] === 0x22, 'meta sin generation');
  const length = metaValue[at + 11];
  return metaValue.subarray(at + 12, at + 12 + length).toString();
}

function withoutCurrentDigest(metaValue) {
  const at = metaValue.indexOf(DIGEST_PAIR);
  assert.ok(at > 0, 'meta sin par digest');
  const out = Buffer.concat([
    metaValue.subarray(0, at),
    metaValue.subarray(at + DIGEST_PAIR.length + 64),
  ]);
  // El objeto current cierra con 7B <pares> justo antes de la
  // clave «previous»: un par menos tras quitar la huella.
  const previousKey = Buffer.concat([
    Buffer.from([0x22, 0x08]), Buffer.from('previous')]);
  const keyAt = out.indexOf(previousKey);
  assert.ok(keyAt > 2 && out[keyAt - 2] === 0x7b, 'cierre de current no hallado');
  out[keyAt - 1] -= 1;
  return out;
}

function withBadCurrentDigest(metaValue) {
  const at = metaValue.indexOf(DIGEST_PAIR);
  assert.ok(at > 0, 'meta sin par digest');
  const out = Buffer.from(metaValue);
  out.fill(0x7a, at + DIGEST_PAIR.length, at + DIGEST_PAIR.length + 64); // 'z'×64
  return out;
}

// Meta antiguo suelto: solo el objeto current, sin huella.
function legacyMeta(metaValue) {
  const currentKey = Buffer.concat([
    Buffer.from([0x22, 0x07]), Buffer.from('current')]);
  const keyAt = metaValue.indexOf(currentKey);
  assert.ok(keyAt > 0, 'meta sin clave current');
  const objectAt = keyAt + currentKey.length;
  assert.equal(metaValue[objectAt], 0x6f, 'current no es objeto');
  const previousKey = Buffer.concat([
    Buffer.from([0x22, 0x08]), Buffer.from('previous')]);
  const previousAt = metaValue.indexOf(previousKey);
  assert.ok(previousAt > objectAt, 'meta sin clave previous');
  // FF 0F + objeto current tal cual (cierra con 7B <pares>).
  const legacy = Buffer.concat([
    Buffer.from([0xff, 0x0f]),
    metaValue.subarray(objectAt, previousAt),
  ]);
  return withoutCurrentDigestLegacy(legacy);
}

function withoutCurrentDigestLegacy(metaValue) {
  const at = metaValue.indexOf(DIGEST_PAIR);
  assert.ok(at > 0, 'meta antiguo sin par digest que quitar');
  const out = Buffer.concat([
    metaValue.subarray(0, at),
    metaValue.subarray(at + DIGEST_PAIR.length + 64),
  ]);
  assert.equal(out[out.length - 2], 0x7b, 'cierre del meta antiguo no hallado');
  out[out.length - 1] -= 1;
  return out;
}

async function expectCorruptCurrentRestoresPrevious(marcaAnterior) {
  const actual = await request('/api/me/backup', { auth: token });
  assert.equal(actual.status, 500, JSON.stringify(actual.body));
  assert.equal(actual.body.code, 'BACKUP_CORRUPT');
  const anterior = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, marcaAnterior);
  // La corrupta tampoco se lista en metadatos; la anterior sí.
  const meta = await request('/api/me/backup?meta=1', { auth: token });
  assert.equal(meta.body.backup, null);
  assert.ok(meta.body.previous);
}

test('Cloudflare m369: corrupción del DO en ejecución y restauración', async (t) => {
  // Estado conocido: actual=21, anterior=20.
  assert.equal((await put(copia(20))).status, 200);
  assert.equal((await put(copia(21))).status, 200);

  // 1) Trozo de la actual dañado (un dígito de la marca): la
  // huella deja de cuadrar, no se entrega y la anterior restaura;
  // subir una nueva no rota la corrupta sobre la anterior buena.
  await stopWrangler();
  const edited = await editDoStorage(({ rows, meta, save }) => {
    const generation = currentGeneration(meta.value);
    const chunk = rows.find((row) => row.key.includes(`:${generation}:`));
    assert.ok(chunk, 'sin trozo de la actual en el DO local');
    const at = chunk.value.indexOf('"marca":21');
    assert.ok(at > 0, 'marca no hallada en el trozo');
    const damaged = Buffer.from(chunk.value);
    damaged[at + 9] = '9'.charCodeAt(0); // 21 -> 29 sin tocar la huella
    save(chunk.key, damaged);
  });
  if (!edited) {
    await startWrangler();
    t.skip('node:sqlite no disponible en este Node; corrupción del DO sin ejecutar');
    return;
  }
  await startWrangler();
  await expectCorruptCurrentRestoresPrevious(20);
  assert.equal((await put(copia(22))).status, 200);
  const trasSubir = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(trasSubir.body.backup.configuracion.settings.marca, 20);

  // 2) Huella eliminada del meta nuevo {current,previous}: es
  // corrupción, no compatibilidad antigua (m369).
  await stopWrangler();
  await editDoStorage(({ meta, save }) => {
    save(meta.key, withoutCurrentDigest(meta.value));
  });
  await startWrangler();
  await expectCorruptCurrentRestoresPrevious(20);
  assert.equal((await put(copia(23))).status, 200);
  const trasSinHuella = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(trasSinHuella.body.backup.configuracion.settings.marca, 20);

  // 3) Huella presente pero malformada en el meta nuevo: corrupta.
  await stopWrangler();
  await editDoStorage(({ meta, save }) => {
    save(meta.key, withBadCurrentDigest(meta.value));
  });
  await startWrangler();
  await expectCorruptCurrentRestoresPrevious(20);
  assert.equal((await put(copia(24))).status, 200);

  // 4) Meta antiguo suelto sin huella: se acepta como actual, sin
  // anterior, y gana huella al rotar (la anterior baja buena).
  await stopWrangler();
  await editDoStorage(({ meta, save }) => {
    save(meta.key, legacyMeta(meta.value));
  });
  await startWrangler();
  const antigua = await request('/api/me/backup', { auth: token });
  assert.equal(antigua.status, 200, JSON.stringify(antigua.body));
  assert.equal(antigua.body.backup.configuracion.settings.marca, 24);
  const sinAnterior = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(sinAnterior.status, 404);
  assert.equal((await put(copia(25))).status, 200);
  const rotada = await request('/api/me/backup?slot=previous', { auth: token });
  assert.equal(rotada.status, 200);
  assert.equal(rotada.body.backup.configuracion.settings.marca, 24);
});
