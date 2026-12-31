// 1.1.5: lockstep determinista (2 y 4 jugadores, latencia simulada),
// comprobación previa, desincronización+resincronización, espectador,
// exportar/importar todo, diagnóstico y regresión de importar juegos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import createCoopLinkModule from '../public/vendor/cooplink/cooplink.mjs';
import { CoopEmulator, extractGbaFromZip } from '../public/emulator.mjs';
import {
  LockstepSession, ChunkAssembler, chunkMessage, evaluatePrecheck,
  inputDelayForPing, combinedStateHash, makeZip, readZip,
  makeExportBundle, readExportBundle, buildDiagnostic,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rom = () => readFileSync(join(root, 'native/linklab/linktest.gba'));

// Una "casa": ejecuta todas las consolas, cable SIO en local.
async function makeHouse(playerCount) {
  const emulators = [];
  for (let i = 0; i < playerCount; i += 1) {
    const emulator = await CoopEmulator.create({
      deviceId: i, playerCount, factory: createCoopLinkModule,
      onSioPacket: (packet) => emulators.forEach((o, j) => { if (j !== i) o.sioReceive(packet); }),
    });
    emulators.push(emulator);
    await emulator.loadRom(rom(), { name: 'linktest.gba' });
    emulator.reset();
    emulator.setPlayerCount(playerCount);
    emulator.setLinkUp(true);
  }
  return emulators;
}
function runFrame(emulators, bits) {
  for (let i = emulators.length - 1; i >= 0; i -= 1) {
    emulators[i].setKeys(bits[i]);
    emulators[i].stepFrame();
  }
}
const inputFor = (frame, player) => ((frame * (player + 3)) % 50 < 10 ? [1, 16, 2, 128][player % 4] : 0);

for (const playerCount of [2, 4]) {
  test(`lockstep determinista con ${playerCount} jugadores y latencia simulada`, async () => {
    const houses = [];
    const sessions = [];
    const delay = inputDelayForPing(90);
    for (let h = 0; h < playerCount; h += 1) {
      houses.push(await makeHouse(playerCount));
      const session = new LockstepSession({ playerCount, localIndex: h, delay });
      session.primeInitialFrames();
      sessions.push(session);
    }
    try {
      // Red simulada: cada mensaje tarda 3 ticks en llegar a las demás casas.
      const inFlight = [];
      const FRAMES = 420;
      for (let tick = 0; tick < FRAMES + 60; tick += 1) {
        for (const item of inFlight.filter((x) => x.at === tick)) {
          sessions.forEach((s, h) => { if (h !== item.from) s.setInput(item.msg.frame, item.msg.player, item.msg.bits); });
        }
        sessions.forEach((session, h) => {
          if (tick < FRAMES) {
            const msg = session.sampleLocalInput(inputFor(session.frame + delay, h));
            inFlight.push({ at: tick + 3, from: h, msg });
          }
          let guard = 0;
          while (session.canAdvance() && guard < 4) {
            const next = session.nextFrame();
            runFrame(houses[h], next.bits);
            guard += 1;
          }
        });
      }
      for (const session of sessions) assert.ok(session.frame >= FRAMES, `frame ${session.frame}`);
      const hashes = houses.map((emus) => combinedStateHash(emus.map((e) => e.saveState())));
      assert.equal(new Set(hashes).size, 1, `casas idénticas: ${hashes.join(',')}`);
      // Y el cable completó las rondas multiplayer en cada casa.
      for (const emus of houses) {
        for (const e of emus) assert.equal(e.getLinkStats().transfersFinished, 16);
      }
    } finally {
      for (const emus of houses) for (const e of emus) await e.destroy();
    }
  });
}

test('desincronización detectada y resincronización con estado completo', async () => {
  const a = await makeHouse(2);
  const b = await makeHouse(2);
  try {
    for (let f = 0; f < 120; f += 1) { runFrame(a, [inputFor(f, 0), inputFor(f, 1)]); runFrame(b, [inputFor(f, 0), inputFor(f, 1)]); }
    // Romper B a propósito: avanza frames de más (la ROM sintética
    // ignora los botones, así que se desincroniza por tiempo).
    for (let f = 0; f < 60; f += 1) runFrame(b, [0, 0]);
    const session = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
    assert.equal(session.recordHash(300, 0, combinedStateHash(a.map((e) => e.saveState()))).status, 'waiting');
    const result = session.recordHash(300, 1, combinedStateHash(b.map((e) => e.saveState())));
    assert.equal(result.status, 'desync');
    // Resync: estado completo de A (jugador 1) troceado hasta B.
    const bundle = makeZip(a.map((e, i) => ({ name: `jugador-${i + 1}.state`, data: e.saveState() })));
    const assembler = new ChunkAssembler();
    let complete = null;
    for (const chunk of chunkMessage('resync-1', 'resync', bundle, { frame: 300 })) {
      complete = assembler.add(chunk) || complete;
    }
    assert.ok(complete);
    const files = await readZip(complete.bytes);
    b.forEach((e, i) => e.loadState(files.get(`jugador-${i + 1}.state`)));
    assert.equal(combinedStateHash(b.map((e) => e.saveState())), combinedStateHash(a.map((e) => e.saveState())));
  } finally {
    for (const e of [...a, ...b]) await e.destroy();
  }
});

test('espectador: sigue los inputs sin aportar botones', () => {
  const spectator = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 3, spectator: true });
  spectator.primeInitialFrames();
  assert.equal(spectator.sampleLocalInput(1), null);
  spectator.setInput(3, 0, 1); spectator.setInput(3, 1, 2);
  assert.ok(spectator.canAdvance());
  assert.deepEqual(spectator.nextFrame().bits, [0, 0]);
});

test('comprobación previa: mismo juego exacto, versión y ping', () => {
  const ok = evaluatePrecheck([
    { name: 'Yuri', version: '1.1.5', gameHash: 'abc', pingMs: 40, online: true },
    { name: 'José', version: '1.1.5', gameHash: 'abc', pingMs: 120, online: true },
  ], { myVersion: '1.1.5', expectedPlayers: 2 });
  assert.equal(ok.ok, true);
  assert.ok(ok.delay >= 2 && ok.delay <= 32);
  const bad = evaluatePrecheck([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', gameHash: 'abc', pingMs: 40, online: true },
    { id: 'jose', name: 'José', version: '1.1.3', gameHash: 'xyz', pingMs: 40, online: true },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  // Sin esperar a nadie: Yuri juega solo y José queda fuera con motivo.
  assert.equal(bad.ok, true);
  assert.deepEqual(bad.playerIds, ['yuri']);
  assert.match(bad.excluded[0].reason, /versión 1\.1\.3/);
});

test('importar juegos: zip con acentos y espacios, .gba suelto y archivo grande', async () => {
  const big = new Uint8Array(16 * 1024 * 1024);
  big.set(rom());
  const zip = makeZip([{ name: 'Pokémon Quetzal edición.gba', data: big }]);
  const extracted = await extractGbaFromZip(zip);
  assert.equal(extracted.name, 'Pokémon Quetzal edición.gba');
  assert.equal(extracted.data.length, big.length);
  // Regresión 1.1.4: renderLibrary usaba state.game.header sin juego
  // elegido y rompía al importar. Debe usar el header del registro.
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  assert.ok(!app.includes('regionLanguage(state.game.header'), 'sin la regresión de la 1.1.4');
  assert.ok(app.includes('regionLanguage(record.header?.gameCode)'));
});

test('exportar todo e importar todo (juego, partida y estados)', async () => {
  const bundle = makeExportBundle({
    gameName: 'Pokémon Quetzal.gba', gameBytes: rom(), gameHash: 'abc123',
    saveBytes: new Uint8Array(32768).fill(7),
    states: [{ slot: 1, data: new Uint8Array([1, 2, 3]), savedAt: 123 }],
    version: '1.1.5',
  });
  const back = await readExportBundle(bundle);
  assert.equal(back.gameName, 'Pokémon Quetzal.gba');
  assert.equal(back.manifest.gameHash, 'abc123');
  assert.equal(back.saveBytes.length, 32768);
  assert.deepEqual([...back.states[0].data], [1, 2, 3]);
  await assert.rejects(() => readExportBundle(makeZip([{ name: 'x.txt', data: new Uint8Array([1]) }])), /manifiesto/);
});

test('diagnóstico copiable sin el juego dentro', () => {
  const text = buildDiagnostic({
    version: '1.1.5', server: 'https://ejemplo', roomCode: 'ABC234', players: 2,
    maxPlayers: 2, localIndex: 0, gameHash: 'abc123', pingMs: 55,
    transport: 'WebRTC directo', coopState: 'en marcha', frame: 600, delay: 4,
    peers: ['Yuri: versión 1.1.5'], errors: ['fallo de prueba'],
  });
  assert.match(text, /1\.1\.5/);
  assert.match(text, /55 ms/);
  assert.match(text, /TURN/);
});

test('guardar y cargar estado cooperativo: orden en el mismo frame para todos', () => {
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 2 });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 2 });
  a.primeInitialFrames(); b.primeInitialFrames();
  const command = a.makeCommand('save-state', { slot: 1 });
  a.scheduleCommand(command); b.scheduleCommand(command);
  for (let f = 0; f < 6; f += 1) {
    for (const s of [a, b]) { s.setInput(f + 2, 0, 0); s.setInput(f + 2, 1, 0); }
    const na = a.nextFrame(); const nb = b.nextFrame();
    assert.equal(na.frame, nb.frame);
    assert.deepEqual(na.commands.map((c) => c.type), nb.commands.map((c) => c.type));
  }
});

test('servidor: espectador en sala llena, coop-signal y botones bloqueados', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const port = 43199;
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'gba115-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GBA_COOPLINK_DATA_DIR: dataDir },
    stdio: 'ignore',
  });
  const req = async (path, token, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    for (let i = 0; i < 50; i += 1) { try { if ((await fetch(base)).ok) break; } catch { /* espera */ } await new Promise((r) => setTimeout(r, 100)); }
    const a = await req('/api/register', null, { username: 'a115', displayName: 'A', password: 'clave-de-prueba' });
    const b = await req('/api/register', null, { username: 'b115', displayName: 'B', password: 'clave-de-prueba' });
    const c = await req('/api/register', null, { username: 'c115', displayName: 'C', password: 'clave-de-prueba' });
    const room = await req('/api/rooms', a.body.token, { name: 'Sala 115', together: true, maxPlayers: 2 });
    const code = room.body.room.code;
    assert.equal((await req('/api/rooms/join', b.body.token, { code })).status, 200);
    assert.equal((await req('/api/rooms/join', c.body.token, { code })).status, 409);
    const spec = await req('/api/rooms/join', c.body.token, { code, spectator: true });
    assert.equal(spec.status, 200);
    assert.equal(spec.body.room.isSpectator, true);
    assert.equal(spec.body.room.members.length, 2);
    assert.equal(spec.body.room.spectators.length, 1);

    const connect = (token) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/${code}/link`, ['gba-cooplink-v1', token]);
      ws.binaryType = 'arraybuffer';
      const messages = [];
      ws.onmessage = (e) => messages.push(e.data);
      ws.onopen = () => resolve({ ws, messages });
      ws.onerror = reject;
    });
    const pa = await connect(a.body.token);
    const pc = await connect(c.body.token);
    await new Promise((r) => setTimeout(r, 200));
    pa.ws.send(JSON.stringify({ v: 1, type: 'coop-signal', signal: { kind: 'precheck-request' } }));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(pc.messages.some((m) => typeof m === 'string' && m.includes('coop-signal')), 'espectador recibe señalización');
    // El espectador no puede mandar datos binarios de juego.
    const frame = new Uint8Array(12); frame[0] = 1; frame[1] = 1;
    pc.ws.send(frame);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(pc.messages.some((m) => typeof m === 'string' && m.includes('spectator-read-only')));
    pa.ws.close(); pc.ws.close();
  } finally {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
