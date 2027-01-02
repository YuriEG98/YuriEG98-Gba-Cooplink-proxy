// Copia completa en la nube por cuenta (2026-12-23, pedido de Yuri):
// subir/bajar configuración + partida + estados sin el juego, cada
// usuario solo la suya, metadatos sin datos y rechazos que no pisan
// la copia anterior. Servidor Node real; Cloudflare se comprueba por
// fuente (mismo módulo de validación y guardado troceado).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateCloudBackup, cloudBackupMeta, cloudBackupSlot,
  cloudBackupDigest, isCloudBackupDigest,
} from '../public/cloud-backup.mjs';
import { createHash } from 'node:crypto';

const port = 43623;
const base = `http://127.0.0.1:${port}`;
let child;
let dataDir;
let yuriToken;
let joseToken;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const copia = (marca) => ({
  version: 1,
  roomCode: 'ABC234',
  gameHash: 'huella-quetzal',
  gameName: 'Pokémon Quetzal.gba',
  configuracion: { version: 1, settings: { theme: 'vino', speed: 2, marca } },
  save: { data: b64(new Uint8Array(32768).fill(marca)) },
  states: [{ slot: 1, data: b64(new Uint8Array([marca, 2, 3])), savedAt: 123 }],
  coopState: { data: b64(new Uint8Array([9, marca])), savedAt: 456, playerCount: 2 },
});

async function request(path, { token, ...options } = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}
const put = (path, body, token) => request(path, { method: 'PUT', token, body: JSON.stringify(body) });
const post = (path, body, token) => request(path, { method: 'POST', token, body: JSON.stringify(body) });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gba-cooplink-copia-'));
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(base);
      if (response.ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const yuri = await post('/api/register', { username: 'yurieg98', password: 'clave-yuri-123' });
  const jose = await post('/api/register', { username: 'josepo777', password: 'clave-jose-123' });
  assert.equal(yuri.status, 201, JSON.stringify(yuri.body));
  assert.equal(jose.status, 201, JSON.stringify(jose.body));
  yuriToken = yuri.body.token;
  joseToken = jose.body.token;
});

after(() => {
  child?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test('validación: solo campos conocidos, sin sesión ni contraseña ni juego', () => {
  const { backup, error } = validateCloudBackup({
    ...copia(7),
    token: 'secreto', password: 'secreto', gameBytes: b64(new Uint8Array([1])),
  });
  assert.equal(error, undefined);
  assert.equal(backup.token, undefined);
  assert.equal(backup.password, undefined);
  assert.equal(backup.gameBytes, undefined);
  assert.equal(backup.save.size, 32768);
  const meta = cloudBackupMeta({ ...backup, updatedAt: 99 }, 1000);
  assert.deepEqual(meta, {
    updatedAt: 99, roomCode: 'ABC234', gameHash: 'huella-quetzal',
    gameName: 'Pokémon Quetzal.gba', size: 1000, hasConfig: true,
    hasSave: true, stateCount: 1, hasCoopState: true,
  });
  assert.ok(validateCloudBackup({}).error.includes('vacía'));
  assert.ok(validateCloudBackup({ save: { data: 'no-es-base64!' } }).error);
  assert.ok(validateCloudBackup({
    states: [{ slot: 1, data: b64(new Uint8Array(2 * 1024 * 1024 + 1)) }],
  }).error);
});

test('sin copia: meta vacío y bajar da mensaje simple', async () => {
  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.equal(meta.status, 200);
  assert.equal(meta.body.backup, null);
  const bajar = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajar.status, 404);
  assert.match(bajar.body.error, /ninguna copia completa/);
  assert.equal(meta.body.previous, null);
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 404);
  assert.equal(anterior.body.code, 'NO_PREVIOUS_BACKUP');
  assert.equal(cloudBackupSlot('previous'), 'previous');
  assert.equal(cloudBackupSlot('otra-cosa'), 'current');
  assert.equal(cloudBackupSlot(undefined), 'current');
  const sinSesion = await request('/api/me/backup?meta=1');
  assert.equal(sinSesion.status, 401);
});

test('subir y bajar la copia completa de tu cuenta', async () => {
  const subida = await put('/api/me/backup', copia(7), yuriToken);
  assert.equal(subida.status, 200, JSON.stringify(subida.body));
  assert.equal(subida.body.backup.gameName, 'Pokémon Quetzal.gba');
  assert.equal(subida.body.backup.hasSave, true);
  assert.ok(subida.body.backup.updatedAt > 0);
  assert.equal(subida.body.previous, null);

  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.equal(meta.body.backup.roomCode, 'ABC234');
  assert.equal(meta.body.backup.stateCount, 1);
  // Metadatos sin datos: ni partida ni configuración dentro.
  assert.equal(meta.body.backup.save, undefined);
  assert.equal(meta.body.backup.configuracion, undefined);
  assert.ok(!JSON.stringify(meta.body).includes(b64(new Uint8Array(64).fill(7))));

  const bajada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajada.status, 200);
  assert.equal(bajada.body.backup.configuracion.settings.marca, 7);
  assert.equal(Buffer.from(bajada.body.backup.save.data, 'base64').length, 32768);
  assert.equal(bajada.body.backup.states[0].slot, 1);
  assert.equal(bajada.body.backup.coopState.playerCount, 2);
});

test('aislamiento: otro usuario no ve ni baja tu copia', async () => {
  const metaJose = await request('/api/me/backup?meta=1', { token: joseToken });
  assert.equal(metaJose.body.backup, null);
  const bajarJose = await request('/api/me/backup', { token: joseToken });
  assert.equal(bajarJose.status, 404);

  // José sube la suya y la de Yuri sigue siendo la de Yuri.
  const subidaJose = await put('/api/me/backup', copia(3), joseToken);
  assert.equal(subidaJose.status, 200);
  const bajadaYuri = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajadaYuri.body.backup.configuracion.settings.marca, 7);
  const bajadaJose = await request('/api/me/backup', { token: joseToken });
  assert.equal(bajadaJose.body.backup.configuracion.settings.marca, 3);
});

test('rechazo por forma o tamaño no pisa la copia anterior', async () => {
  const malaForma = await put('/api/me/backup', { save: { data: '!!!' } }, yuriToken);
  assert.equal(malaForma.status, 400);
  const vacia = await put('/api/me/backup', {}, yuriToken);
  assert.equal(vacia.status, 400);
  const estadoEnorme = await put('/api/me/backup', {
    states: [{ slot: 1, data: b64(new Uint8Array(2 * 1024 * 1024 + 1)) }],
  }, yuriToken);
  assert.equal(estadoEnorme.status, 400);
  const bajada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajada.body.backup.configuracion.settings.marca, 7);
});

test('subir una nueva guarda la anterior y se puede bajar', async () => {
  const subida = await put('/api/me/backup', copia(8), yuriToken);
  assert.equal(subida.status, 200);
  assert.ok(subida.body.previous.updatedAt > 0);
  const bajada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajada.body.backup.configuracion.settings.marca, 8);
  assert.equal(bajada.body.slot, 'current');
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.slot, 'previous');
  assert.equal(anterior.body.backup.configuracion.settings.marca, 7);
  assert.equal(Buffer.from(anterior.body.backup.save.data, 'base64').length, 32768);
  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.ok(meta.body.backup.updatedAt >= meta.body.previous.updatedAt);
  assert.equal(meta.body.previous.save, undefined);
  assert.equal(meta.body.previous.configuracion, undefined);
});

test('solo se conserva una anterior: la tercera subida descarta la más vieja', async () => {
  const subida = await put('/api/me/backup', copia(9), yuriToken);
  assert.equal(subida.status, 200);
  const bajada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajada.body.backup.configuracion.settings.marca, 9);
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.body.backup.configuracion.settings.marca, 8);
});

test('una subida rechazada no rota actual ni anterior', async () => {
  const mala = await put('/api/me/backup', { save: { data: '!!!' } }, yuriToken);
  assert.equal(mala.status, 400);
  const bajada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(bajada.body.backup.configuracion.settings.marca, 9);
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.body.backup.configuracion.settings.marca, 8);
});

test('la anterior también es solo de tu cuenta', async () => {
  // José solo ha subido una copia: no tiene anterior y no ve la de Yuri.
  const anteriorJose = await request('/api/me/backup?slot=previous', { token: joseToken });
  assert.equal(anteriorJose.status, 404);
  const metaJose = await request('/api/me/backup?meta=1', { token: joseToken });
  assert.equal(metaJose.body.previous, null);
});

test('la app tiene los botones y llama a las rutas de la copia', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(html.includes('id="uploadCloudBackupButton"'));
  assert.ok(html.includes('Subir copia completa a la nube'));
  assert.ok(html.includes('id="downloadCloudBackupButton"'));
  assert.ok(html.includes('Bajar copia completa de la nube'));
  assert.ok(html.includes('id="downloadPreviousCloudBackupButton"'));
  assert.ok(html.includes('Bajar copia anterior de la nube'));
  assert.ok(app.includes("api('/api/me/backup', {"));
  assert.ok(app.includes("api('/api/me/backup?meta=1')"));
  assert.ok(app.includes("'/api/me/backup?slot=previous'"));
  assert.ok(app.includes("downloadCloudBackup('previous')"));
  assert.ok(app.includes('collectConfiguracion()'));
  assert.ok(app.includes('applyConfiguracion(backup.configuracion)'));
  // Nunca se aplica partida de otro juego.
  assert.ok(app.includes('backup.gameHash === state.game.hash'));
});

test('Cloudflare: misma ruta, validación compartida y troceado propio', () => {
  const cf = readFileSync(new URL('../cloudflare/src/index.js', import.meta.url), 'utf8');
  const node = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  for (const src of [cf, node]) {
    assert.ok(src.includes("'/api/me/backup'"));
    assert.ok(src.includes('validateCloudBackup(body)'));
    assert.ok(src.includes('BACKUP_REQUEST_MAX_BYTES'));
    assert.ok(src.includes('cloudBackupMeta'));
  }
  // Troceado por generación en claves propias, nunca en db:v1.
  assert.ok(cf.includes('backup:v1:${userId}:meta'));
  assert.ok(cf.includes('backupChunkKey(userId, generation, i)'));
  assert.ok(cf.includes('previous?.generation'));
  assert.ok(cf.includes('cloudBackupSlot(searchParams.get'));
  assert.ok(node.includes('cloudBackupSlot(searchParams.get'));
  assert.ok(node.includes('gba-cooplink-backups-v3'));
  assert.ok(!cf.includes('this.db.backup'));
  // Node: archivo por usuario fuera de db.json.
  assert.ok(node.includes("join(DATA_DIR, 'backups')"));
});

// --- Revisión ChatGPT 2027-01-01: huella persistida, publicación
// segura, concurrencia. Estado al llegar aquí: Yuri actual=9,
// anterior=8; José actual=3 sin anterior.

function backupFileOnDisk() {
  const dir = join(dataDir, 'backups');
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
  // El de Yuri es el que tiene anterior (José solo subió una).
  for (const name of files) {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    if (parsed.previous) return { path: join(dir, name), parsed };
  }
  throw new Error('sin archivo con anterior');
}
const digestOf = (backup) => createHash('sha256')
  .update(JSON.stringify(backup)).digest('hex');

test('huella: helper compartido SHA-256 del texto exacto', async () => {
  const digest = await cloudBackupDigest('{"a":1}');
  assert.equal(digest, createHash('sha256').update('{"a":1}').digest('hex'));
  assert.ok(isCloudBackupDigest(digest));
  assert.ok(!isCloudBackupDigest('xyz'));
  assert.ok(!isCloudBackupDigest(null));
});

test('concurrencia Node: dos PUT a la vez, actual y anterior íntegras', async () => {
  const [a, b] = await Promise.all([
    put('/api/me/backup', copia(10), yuriToken),
    put('/api/me/backup', copia(11), yuriToken),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const actual = await request('/api/me/backup', { token: yuriToken });
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  const marcas = [
    actual.body.backup.configuracion.settings.marca,
    anterior.body.backup.configuracion.settings.marca,
  ].sort((x, y) => x - y);
  // Una de las dos es la actual y la otra la anterior: ninguna se
  // pierde ni queda mezclada con la de antes (9).
  assert.deepEqual(marcas, [10, 11]);
  // En disco: formato v3 con huella persistida que cuadra en ambas.
  const { parsed } = backupFileOnDisk();
  assert.equal(parsed.format, 'gba-cooplink-backups-v3');
  assert.equal(parsed.current.digest, digestOf(parsed.current.backup));
  assert.equal(parsed.previous.digest, digestOf(parsed.previous.backup));
});

test('corrupción Node: actual dañada no se entrega y la anterior restaura', async () => {
  const { path, parsed } = backupFileOnDisk();
  const marcaAnterior = parsed.previous.backup.configuracion.settings.marca;
  // Dañar la actual sin tocar su huella persistida.
  parsed.current.backup.configuracion.settings.marca = 99;
  writeFileSync(path, JSON.stringify(parsed));
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 500);
  assert.equal(actual.body.code, 'BACKUP_CORRUPT');
  // Restauración de la anterior: sigue bajando buena.
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, marcaAnterior);
  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.equal(meta.body.backup, null);
  assert.ok(meta.body.previous);
  // Subir una nueva no rota la corrupta sobre la anterior buena.
  const subida = await put('/api/me/backup', copia(12), yuriToken);
  assert.equal(subida.status, 200);
  const nueva = await request('/api/me/backup', { token: yuriToken });
  assert.equal(nueva.body.backup.configuracion.settings.marca, 12);
  const anterior2 = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior2.body.backup.configuracion.settings.marca, marcaAnterior);
});

test('interrupción Node: un temporal a medias no afecta a las copias', async () => {
  const { path } = backupFileOnDisk();
  writeFileSync(`${path}.1234.muerto.tmp`, '{"format":"gba-cooplink-backups-v3","current":{"backup"');
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 200);
  assert.equal(actual.body.backup.configuracion.settings.marca, 12);
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
});

test('publicación segura y candado: fuente Node y Cloudflare', () => {
  const cf = readFileSync(new URL('../cloudflare/src/index.js', import.meta.url), 'utf8');
  const node = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  // Node: temporal único, fsync, relectura+huella antes de renombrar,
  // limpieza del temporal y error honesto sin pisar lo anterior.
  assert.ok(node.includes('randomUUID()}.tmp'));
  assert.ok(node.includes("flag: 'wx'"));
  assert.ok(node.includes('fsyncSync(fd)'));
  assert.ok(node.indexOf('backupEntryDigest(entry.backup) !== entry.digest')
    < node.indexOf('renameSync(temp, path)'));
  assert.ok(node.includes('unlinkSync(temp)'));
  assert.ok(node.includes("'BACKUP_STORE_FAILED'"));
  assert.ok(node.includes("'BACKUP_CORRUPT'"));
  // Cloudflare: candado por cuenta, huella en el meta, relectura de
  // trozos antes de escribir el meta, limpieza si falla a mitad.
  assert.ok(cf.includes('this.backupLocks = new Map()'));
  assert.ok(cf.includes('storeCloudBackupLocked'));
  assert.ok(cf.includes('cloudBackupDigest(text)'));
  assert.ok(cf.indexOf('check.corrupt')
    < cf.indexOf('await this.ctx.storage.put(this.backupMetaKey(userId)'));
  assert.ok(cf.includes('await this.ctx.storage.delete(writtenKeys)'));
  assert.ok(cf.includes("'BACKUP_STORE_FAILED'"));
  assert.ok(cf.includes("'BACKUP_CORRUPT'"));
  assert.ok(cf.includes('crypto.randomUUID()'));
});

// --- Corrección m369 (ChatGPT, 2027-01-02): sin huella solo valen
// los formatos antiguos conocidos (v1 suelta, v2); el v3 la exige
// válida y una huella presente malformada es corrupción siempre.
// Estado al llegar aquí: Yuri actual=12, anterior=10 u 11.

test('m369 Node: v3 sin huella en la actual es corrupta y la anterior restaura', async () => {
  const { path, parsed } = backupFileOnDisk();
  const marcaAnterior = parsed.previous.backup.configuracion.settings.marca;
  const original = JSON.stringify(parsed);
  delete parsed.current.digest;
  writeFileSync(path, JSON.stringify(parsed));
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 500);
  assert.equal(actual.body.code, 'BACKUP_CORRUPT');
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, marcaAnterior);
  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.equal(meta.body.backup, null);
  assert.ok(meta.body.previous);
  // Restaurar el archivo bueno para las siguientes pruebas.
  writeFileSync(path, original);
  const restaurada = await request('/api/me/backup', { token: yuriToken });
  assert.equal(restaurada.status, 200);
  assert.equal(restaurada.body.backup.configuracion.settings.marca, 12);
});

test('m369 Node: v3 con huella malformada o vacía es corrupta', async () => {
  const { path, parsed } = backupFileOnDisk();
  const marcaAnterior = parsed.previous.backup.configuracion.settings.marca;
  const original = JSON.stringify(parsed);
  for (const mala of ['no-es-huella', '']) {
    const danado = JSON.parse(original);
    danado.current.digest = mala;
    writeFileSync(path, JSON.stringify(danado));
    const actual = await request('/api/me/backup', { token: yuriToken });
    assert.equal(actual.status, 500, `huella ${JSON.stringify(mala)}`);
    assert.equal(actual.body.code, 'BACKUP_CORRUPT');
    const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
    assert.equal(anterior.status, 200);
    assert.equal(anterior.body.backup.configuracion.settings.marca, marcaAnterior);
  }
  writeFileSync(path, original);
});

test('m369 Node: v2 sin huella se acepta y gana huella al rotar', async () => {
  const { path, parsed } = backupFileOnDisk();
  const marcaAnterior = parsed.previous.backup.configuracion.settings.marca;
  // Archivo antiguo v2: actual+anterior sin huella en ninguna.
  writeFileSync(path, JSON.stringify({
    format: 'gba-cooplink-backups-v2',
    current: { backup: parsed.current.backup, size: parsed.current.size },
    previous: { backup: parsed.previous.backup, size: parsed.previous.size },
  }));
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 200);
  assert.equal(actual.body.backup.configuracion.settings.marca, 12);
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, marcaAnterior);
  // Al subir, la v2 rota a anterior ya en v3 y con huella válida.
  const subida = await put('/api/me/backup', copia(13), yuriToken);
  assert.equal(subida.status, 200);
  const enDisco = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(enDisco.format, 'gba-cooplink-backups-v3');
  assert.equal(enDisco.previous.backup.configuracion.settings.marca, 12);
  assert.equal(enDisco.previous.digest, digestOf(enDisco.previous.backup));
  assert.equal(enDisco.current.digest, digestOf(enDisco.current.backup));
});

test('m369 Node: huella malformada en formato antiguo también es corrupta', async () => {
  const { path, parsed } = backupFileOnDisk();
  // Estado: actual=13, anterior=12 (v3). Se reescribe como v2 con
  // huella presente pero malformada en la actual: no vale como
  // compatibilidad antigua.
  writeFileSync(path, JSON.stringify({
    format: 'gba-cooplink-backups-v2',
    current: {
      backup: parsed.current.backup, size: parsed.current.size, digest: 'xyz',
    },
    previous: { backup: parsed.previous.backup, size: parsed.previous.size },
  }));
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 500);
  assert.equal(actual.body.code, 'BACKUP_CORRUPT');
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 200);
  assert.equal(anterior.body.backup.configuracion.settings.marca, 12);
  // Copia suelta v1 con huella malformada dentro: corrupta igual.
  writeFileSync(path, JSON.stringify({ ...parsed.current.backup, digest: 'xyz' }));
  const sueltaMala = await request('/api/me/backup', { token: yuriToken });
  assert.equal(sueltaMala.status, 500);
  assert.equal(sueltaMala.body.code, 'BACKUP_CORRUPT');
  // Copia suelta v1 sin huella (la de producción antigua): se
  // acepta como actual y gana huella al rotar a anterior.
  writeFileSync(path, JSON.stringify(parsed.current.backup));
  const suelta = await request('/api/me/backup', { token: yuriToken });
  assert.equal(suelta.status, 200);
  assert.equal(suelta.body.backup.configuracion.settings.marca, 13);
  const subida = await put('/api/me/backup', copia(14), yuriToken);
  assert.equal(subida.status, 200);
  const enDisco = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(enDisco.format, 'gba-cooplink-backups-v3');
  assert.equal(enDisco.previous.backup.configuracion.settings.marca, 13);
  assert.equal(enDisco.previous.digest, digestOf(enDisco.previous.backup));
});

test('m369 Node: v3 sin huella en la anterior es corrupta y la actual baja', async () => {
  const { path, parsed } = backupFileOnDisk();
  // Estado: actual=14, anterior=13 (v3). Sin huella en la anterior
  // también es corrupción: el v3 la exige en las dos entradas.
  delete parsed.previous.digest;
  writeFileSync(path, JSON.stringify(parsed));
  const anterior = await request('/api/me/backup?slot=previous', { token: yuriToken });
  assert.equal(anterior.status, 500);
  assert.equal(anterior.body.code, 'BACKUP_CORRUPT');
  const actual = await request('/api/me/backup', { token: yuriToken });
  assert.equal(actual.status, 200);
  assert.equal(actual.body.backup.configuracion.settings.marca, 14);
  const meta = await request('/api/me/backup?meta=1', { token: yuriToken });
  assert.ok(meta.body.backup);
  assert.equal(meta.body.previous, null);
});
