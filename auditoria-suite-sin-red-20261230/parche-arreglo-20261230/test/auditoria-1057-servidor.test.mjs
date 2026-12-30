// Regresión auditoría sello 1057: servidor Cloudflare/Node y Android.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const cf = readFileSync(new URL('../cloudflare/src/index.js', import.meta.url), 'utf8');
const node = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const inject = readFileSync(
  new URL('../android/app/src/main/assets/inject.js', import.meta.url), 'utf8');
const main = readFileSync(new URL(
  '../android/app/src/main/java/com/yuri/gbacooplink/MainActivity.java',
  import.meta.url), 'utf8');

test('13: partidas en claves/archivos propios con migración y tope global', () => {
  for (const src of [cf, node]) {
    assert.match(src, /save:v2:/);
    assert.match(src, /savehist:v2:/);
    assert.match(src, /MAX_TOTAL_SAVES/);
    assert.match(src, /MAX_TOTAL_SAVE_BYTES/);
    assert.match(src, /savesSplit/);
  }
});

test('14: cubo por IP sola, tope de entradas y hash ficticio', () => {
  for (const src of [cf, node]) {
    assert.match(src, /AUTH_IP_RATE_MAX/);
    assert.match(src, /MAX_AUTH_ATTEMPT_ENTRIES/);
  }
  assert.match(cf, /PBKDF2 ficticio|ficticio/);
  assert.match(node, /scrypt ficticio/);
});

test('15: cuerpo Cloudflare con tope antes de bufferear', () => {
  assert.match(cf, /content-length/);
  assert.match(cf, /getReader\(\)/);
  assert.match(cf, /reader\.cancel\(\)/);
});

test('16: inject no repite lo no duplicable si pudo llegar', () => {
  assert.match(inject, /provablyNotSent/);
  assert.match(inject, /\/api\/recover/);
  assert.match(inject, /change-code/);
  assert.match(inject, /pudo haber llegado/);
});

test('17: revalidación tras await en WS y subida Cloudflare', () => {
  assert.match(cf, /Revalidar tras los await/);
  assert.match(cf, /Revalidar tras el await/);
});

test('18/20: límites join/escrituras y estadísticas persistidas', () => {
  for (const src of [cf, node]) {
    assert.match(src, /JOIN_RATE_MAX/);
    assert.match(src, /WRITE_RATE_MAX/);
    assert.match(src, /statsSavedAt/);
  }
});

test('25/28: mando modo teclado y Toast según tipo', () => {
  assert.match(main, /looksLikeGamepad\(event\.getDevice\(\)\)/);
  assert.match(main, /downloadKind/);
  assert.match(main, /Estado guardado/);
  assert.match(main, /Diagnóstico guardado/);
});

test('13 Node: migración db.json inline -> archivos, reinicio y descarga', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gba-1057-'));
  const saveBytes = Buffer.alloc(64, 7);
  const histBytes = Buffer.alloc(64, 9);
  const save = {
    roomCode: 'ABC123', userId: 'user-1',
    data: saveBytes.toString('base64'), size: saveBytes.length,
    hash: createHash('sha256').update(saveBytes).digest('hex'),
    updatedAt: 1700000000000, device: null, gameHash: 'gamehash1',
    history: [{
      id: 'hist-1', data: histBytes.toString('base64'), size: histBytes.length,
      hash: createHash('sha256').update(histBytes).digest('hex'),
      updatedAt: 1690000000000, device: null, gameHash: 'gamehash1',
    }],
  };
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [], sessions: [], rooms: [], saves: [save], reports: [],
  }));
  const port = 4600 + Math.floor(Math.random() * 300);
  const start = () => spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      GBA_COOPLINK_DATA_DIR: dataDir,
    },
    stdio: 'ignore',
  });
  const waitUp = async () => {
    for (let i = 0; i < 50; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/version`);
        if (res.ok) return;
      } catch { /* aún no */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('servidor no arrancó');
  };
  // Parar registrando la salida ANTES de SIGTERM: si se registra
  // después, un proceso que sale rápido pierde el evento 'exit' y
  // el test espera para siempre (cuelgue hallado por Chati, puente
  // m159). Salvaguarda SIGKILL a los 2 s. Sin cambiar aserciones.
  const stop = async (proc) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill();
    const timer = setTimeout(() => proc.kill('SIGKILL'), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  let child = start();
  try {
    await waitUp();
    // Migrado: db.json sin partidas y archivos propios creados.
    const core = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
    assert.equal(core.savesSplit, true);
    assert.deepEqual(core.saves, []);
    assert.ok(readdirSync(join(dataDir, 'saves')).some((n) => n.endsWith('.json')));
    assert.ok(readdirSync(join(dataDir, 'saves-history'))
      .some((n) => n.endsWith('.json')));
    await stop(child);
    // Reinicio: la partida sigue en su archivo.
    child = start();
    await waitUp();
    const files = readdirSync(join(dataDir, 'saves')).filter((n) => n.endsWith('.json'));
    const stored = JSON.parse(readFileSync(join(dataDir, 'saves', files[0]), 'utf8'));
    assert.equal(stored.data, save.data);
    assert.ok(existsSync(join(dataDir, 'saves-history')));
  } finally {
    await stop(child);
  }
});
