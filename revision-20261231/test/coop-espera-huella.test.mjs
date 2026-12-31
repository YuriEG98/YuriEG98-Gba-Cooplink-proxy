// Fallo real de Yuri 2026-12-19 14:53: sesión esperando botones con
// resincronización automática en bucle («intento 1 de 3» cada 15 s),
// JLSA con huella distinta y «esperando a jugadores» dentro del juego.
// Causas: la huella era del contenedor (.zip vs .gba = huellas distintas
// con el mismo juego) y el contador de intentos se reiniciaba con el
// avance breve de los frames rellenados al resincronizar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractGbaFromZip } from '../public/emulator.mjs';
import {
  AutoResyncTracker, AUTO_RESYNC_MAX_ATTEMPTS, LockstepSession,
  inputDelayForPing, makeZip, romCompatibilityHash, selectCoopPlayers,
  validateSessionPlayers,
} from '../public/coop115.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// ROM sintético: cabecera mínima + relleno determinista.
const rom = new Uint8Array(4096);
for (let i = 0; i < rom.length; i += 1) rom[i] = (i * 31 + 7) & 0xff;
rom.set(new TextEncoder().encode('SINTETICO'), 0xa0);

test('misma huella: .gba, .zip, zip con otro nombre y zip con .sav dentro', async () => {
  const asGba = await romCompatibilityHash(rom, 'Quetzal.gba');
  const asZip = await romCompatibilityHash(
    makeZip([{ name: 'Quetzal.gba', data: rom }]), 'Quetzal.zip');
  const otherName = await romCompatibilityHash(
    makeZip([{ name: 'otro nombre (1).gba', data: rom }]), 'descarga (2).zip');
  const withSave = await romCompatibilityHash(makeZip([
    { name: 'Quetzal.sav', data: new Uint8Array(128).fill(9) },
    { name: 'juego/Quetzal.gba', data: rom },
  ]), 'Quetzal + partida.zip');
  assert.equal(asZip, asGba);
  assert.equal(otherName, asGba);
  assert.equal(withSave, asGba);
});

test('ROM realmente distinto: huella distinta y queda fuera con aviso', async () => {
  const other = rom.slice();
  other[1000] ^= 0xff;
  const mine = await romCompatibilityHash(rom, 'a.gba');
  const theirs = await romCompatibilityHash(makeZip([{ name: 'a.gba', data: other }]), 'a.zip');
  assert.notEqual(mine, theirs);
  const r = selectCoopPlayers([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', gameHash: mine, pingMs: 155, online: true, responded: true },
    { id: 'jlsa', name: 'JLSA', version: '1.1.5', gameHash: theirs, pingMs: 151, online: true, responded: true },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.deepEqual(r.playerIds, ['yuri']);
  assert.match(r.excluded[0].reason, /no es el mismo exacto/);
});

test('mismo juego .gba vs .zip: sesión conjunta permitida (diagnóstico de Yuri)', async () => {
  const yuriHash = await romCompatibilityHash(makeZip([{ name: 'Quetzal.gba', data: rom }]), 'Quetzal.zip');
  const jlsaHash = await romCompatibilityHash(rom, 'Quetzal.gba');
  const r = selectCoopPlayers([
    { id: 'yuri', name: 'Yuri', version: '1.1.5', gameHash: yuriHash, pingMs: 155, online: true, responded: true },
    { id: 'jugador2', name: 'jugador2', version: '', gameHash: '', pingMs: null, online: false, responded: false },
    { id: 'jlsa', name: 'JLSA', version: '1.1.5', gameHash: jlsaHash, pingMs: 151, online: true, responded: true },
  ], { myVersion: '1.1.5', myId: 'yuri' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.playerIds, ['yuri', 'jlsa']);
  assert.deepEqual(r.excluded.map((e) => e.name), ['jugador2']);
  assert.equal(r.delay, 13, 'retraso cubre la ida por el relé con ping 155/151');
});

test('sesión propuesta con huella distinta dentro: se detecta y no se entra', () => {
  const start = {
    playerIds: ['yuri', 'jlsa'], gameHash: 'aaa',
    players: [
      { id: 'yuri', name: 'Yuri', gameHash: 'aaa' },
      { id: 'jlsa', name: 'JLSA', gameHash: 'bbb' },
    ],
  };
  const check = validateSessionPlayers(start, { myId: 'yuri', myGameHash: 'aaa' });
  assert.equal(check.ok, false);
  assert.deepEqual(check.mismatched.map((m) => m.name), ['JLSA']);
});

test('resync automática: intentos 1, 2, 3 y para (sin bucle intento 1)', () => {
  const tracker = new AutoResyncTracker();
  let now = 1_000_000;
  const seen = [];
  for (let round = 0; round < 10; round += 1) {
    // Espera larga -> intento; luego avance breve de frames rellenados
    // por la resincronización (delay), que antes reiniciaba el contador.
    assert.equal(tracker.shouldAttempt(16000, now), round < AUTO_RESYNC_MAX_ATTEMPTS);
    if (round < AUTO_RESYNC_MAX_ATTEMPTS) seen.push(tracker.recordAttempt(now));
    tracker.recordAdvance(12);
    now += 25000;
    if (round >= AUTO_RESYNC_MAX_ATTEMPTS) {
      assert.equal(tracker.exhausted(16000, now), true);
    }
  }
  assert.deepEqual(seen, [1, 2, 3]);
  // Avance sostenido de verdad sí perdona los intentos.
  tracker.recordAdvance(600);
  assert.equal(tracker.attempts, 0);
});

test('compañero que deja de mandar botones: se suelta y la partida sigue', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  s.primeInitialFrames();
  for (let f = 0; f < 20; f += 1) {
    s.sampleLocalInput(1);
    s.setInput(s.frame + 4, 1, 2);
    assert.ok(s.canAdvance());
    s.nextFrame();
  }
  // El compañero desaparece: ya no llegan sus botones. Se agotan los
  // que ya había mandado por adelantado y la partida se atasca.
  for (let f = 0; f < 20 && s.canAdvance(); f += 1) { s.sampleLocalInput(1); s.nextFrame(); }
  for (let f = 0; f < 10; f += 1) s.sampleLocalInput(1);
  assert.equal(s.canAdvance(), false);
  assert.deepEqual(s.missingPlayers(), [1]);
  assert.equal(s.dropPlayer(1), true);
  assert.deepEqual(s.missingPlayers(), []);
  for (let f = 0; f < 30; f += 1) {
    s.sampleLocalInput(1);
    assert.ok(s.canAdvance(), `frame ${s.frame} tras soltar`);
    assert.equal(s.nextFrame().bits[1], 0);
  }
  // Y tras resincronizar sigue soltado: no se le vuelve a esperar.
  s.resetToFrame(s.frame + s.delay);
  for (let f = 0; f < 20; f += 1) {
    s.sampleLocalInput(0);
    assert.ok(s.canAdvance());
    s.nextFrame();
  }
});

test('muestreo acotado y reenvío del frame atascado', () => {
  const s = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 7 });
  s.primeInitialFrames();
  let sent = 0;
  for (let i = 0; i < 500; i += 1) if (s.sampleLocalInput(i & 3)) sent += 1;
  assert.ok(sent <= 7 + 45 + 1, `muestreados ${sent} sin ejecutar: acotado`);
  const resend = s.resendMessage(10);
  assert.ok(resend.history.some(([f]) => f === 10), 'reenvía desde el frame pedido');
  const peer = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 7 });
  peer.primeInitialFrames();
  peer.applyInputMessage(resend);
  assert.notEqual(peer.inputs.get(10)?.[1], undefined);
});

test('retraso con ping ~155 ms cubre la ida por el relé', () => {
  // Ida ≈ ping entero + margen jitter 50 ms: 205 ms = 13 frames.
  assert.equal(inputDelayForPing(155), 13);
  assert.ok(inputDelayForPing(1000) <= 32);
});

test('cableado en app: huella del ROM, tracker, soltar, guía y salida', () => {
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  assert.ok(app.includes('romCompatibilityHash(raw, file.name)'), 'huella al importar');
  assert.ok(!app.includes('const hash = await sha256(file)'), 'ya no huella del contenedor');
  assert.ok(app.includes('migrateGameHash'), 'migración de huellas viejas');
  assert.ok(app.includes('new AutoResyncTracker()'), 'tracker de resync');
  assert.ok(!app.includes('coop.autoResyncAttempts = 0'), 'sin reinicio del contador al avanzar');
  assert.ok(!app.includes('coop.session.dropPlayer(i)'), 'nadie sale por timeout con latencia alta');
  assert.ok(app.includes("kind: 'input-request'"), 'petición de reenvío');
  assert.ok(app.includes('validateSessionPlayers(start'), 'validación de sesión');
  assert.ok(app.includes('coopExitButton'), 'botón salir de la espera');
  assert.ok(html.includes('Cómo jugar juntos, en orden'), 'guía paso a paso');
  assert.ok(html.includes('esperando a jugadores'), 'explica la espera dentro del juego');
  assert.ok(app.includes('entrad al cooperativo/2P dentro del juego a la vez'), 'orden explicado al arrancar');
});

test('zip con varios .gba en distinto orden: mismo juego y misma huella', async () => {
  const small = new Uint8Array(1024).fill(3);
  const zipA = makeZip([{ name: 'extra.gba', data: small }, { name: 'Quetzal.gba', data: rom }]);
  const zipB = makeZip([{ name: 'Quetzal.gba', data: rom }, { name: 'extra.gba', data: small }]);
  assert.equal(await romCompatibilityHash(zipA, 'a.zip'), await romCompatibilityHash(zipB, 'b.zip'));
  assert.deepEqual((await extractGbaFromZip(zipA)).data, rom);
  assert.deepEqual((await extractGbaFromZip(zipB)).data, rom);
});
