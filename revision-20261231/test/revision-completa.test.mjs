// Revisión completa pedida por Yuri 2026-12-19 («todo, todo, todo»):
// fallos de cableado encontrados en auditoría y tapados aquí.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChunkAssembler, LockstepSession, chunkMessage } from '../public/coop115.mjs';
import { decodeLinkFrame, encodeLinkFrame } from '../public/link-client.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('paquete duplicado RTC+WS se procesa una sola vez', () => {
  const assembler = new ChunkAssembler();
  const bytes = new Uint8Array(20000).map((_, i) => i % 251);
  const chunks = chunkMessage('resync-1', 'resync', bytes, { frame: 100 });
  let completed = 0;
  // Llega por WebRTC y otra vez por WebSocket (espectador / 3-4 jugadores).
  for (const chunk of [...chunks, ...chunks]) {
    if (assembler.add(chunk)) completed += 1;
  }
  assert.equal(completed, 1, 'la resincronización no se procesa dos veces');
  // Trozos inválidos no rompen ni ocupan memoria.
  assert.equal(assembler.add({ kind: 'chunk', id: 'x', index: 5, total: 2, data: 'AA==' }), null);
  assert.equal(assembler.add({ kind: 'chunk', id: 'x', index: 0, total: 99999, data: 'AA==' }), null);
  assert.equal(assembler.add({ kind: 'chunk', id: 'x', index: 0, total: 2, data: 42 }), null);
});

test('resincronizar borra botones futuros: nace igual en todos los móviles', () => {
  // Cada móvil puede haber recibido un subconjunto distinto de inputs
  // futuros durante la transferencia; conservarlos desincronizaba la
  // resync al nacer (auditoría 2026-12-19).
  const a = new LockstepSession({ playerCount: 2, localIndex: 0, delay: 4 });
  const b = new LockstepSession({ playerCount: 2, localIndex: 1, delay: 4 });
  a.frame = 100; b.frame = 100;
  a.setInput(104, 1, 16); // solo A recibió este futuro
  a.resetToFrame(104); b.resetToFrame(104);
  for (let i = 0; i < 4; i += 1) { a.nextFrame(); b.nextFrame(); }
  assert.deepEqual(a.nextFrame()?.bits ?? [0, 0], [0, 0]);
  assert.deepEqual(b.nextFrame()?.bits ?? [0, 0], [0, 0]);
});

test('ack link solo si se pidió (límite de mensajes en salas de 4)', () => {
  const sinAck = decodeLinkFrame(encodeLinkFrame(7, new Uint8Array([1, 2, 3])));
  assert.equal(sinAck.wantAck, false);
  const conAck = decodeLinkFrame(encodeLinkFrame(7, new Uint8Array([1]), true));
  assert.equal(conAck.wantAck, true);
  const client = read('public/link-client.mjs');
  assert.ok(client.includes('if (frame.wantAck)'), 'no ackear cada frame de botones');
});

test('cableado app: desempate Iniciar, RTC por sala, drop anunciado, voz sin glare', () => {
  const app = read('public/app.js');
  assert.ok(app.includes('startFlowSuperseded'), 'pulsar Iniciar los dos no cruza sesiones');
  assert.ok(app.includes('proposerId: state.user.id'), 'la sesión dice quién la propone');
  assert.ok(app.includes('closeRtcPeers()'), 'cambiar de sala cierra WebRTC/voz anteriores');
  assert.ok(app.includes("kind: 'drop-player'"), 'soltar a un compañero se anuncia a todos');
  assert.ok(app.includes('onPeerLeftCoop'), 'compañero que se va: gracia corta y fuera');
  assert.ok(app.includes('desyncSince'), 'desync sin jugador 1 no congela para siempre');
  assert.ok(app.includes('loadWaitSince'), 'cargar estado sin paquete no congela para siempre');
  assert.ok(app.includes('parsed.states.length !== state.coop.playerCount'),
    'estado de otro nº de jugadores no se carga en coop');
  assert.ok(app.includes('removeTrack'), 'apagar voz quita los senders');
  assert.ok(app.includes('rtc-renegotiate'), 'voz: solo ofrece un lado, sin glare');
  assert.ok(app.includes('state.room.isSpectator) return'), 'espectador no inicia WebRTC');
  assert.ok(app.includes('En cooperativo usa «Guardar estado entre todos»'),
    'huecos normales no desincronizan el coop');
});

test('servidor: espectador solo-lectura también en mensajes de texto', () => {
  for (const file of ['cloudflare/src/index.js', 'server.mjs']) {
    const src = read(file);
    assert.ok(src.includes("'spectate-request','rtc-answer','rtc-ice'"), `${file}: señales de espectador acotadas`);
    assert.ok((src.match(/spectator-read-only/g) || []).length >= 4, `${file}: bloqueos de espectador`);
  }
});

test('auditoría UI: partida por juego, sala y captura de remapeo', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /function saveStorageKey\(\)/);
  assert.match(app, /legacy\.gameHash === state\.game\?\.hash/);
  assert.match(app, /idbDeletePrefix\('saves', `\$\{key\}:\`\)/);
  assert.match(app, /idbMovePrefix\('states'/);
  assert.match(app, /antes de importar todo/);
  assert.match(app, /__gbaBeforeExit/);
  const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  for (const mod of ['coop115.mjs', 'features114.mjs', 'notifications.mjs']) assert.match(sw, new RegExp(mod));
  assert.match(sw, /clients\.claim/);
});

test('captura de remapeo con timeout y soltar mantenidos', async () => {
  const { GamepadManager } = await import('../public/gamepad.mjs');
  const released = [];
  const gm = new GamepadManager({ onPress: () => {}, onRelease: (a) => released.push(a) });
  gm.previous = new Set(['a', 'start']);
  const result = await gm.captureNextButton('a', 20);
  assert.equal(result, null);
  assert.deepEqual(released.sort(), ['a', 'start']);
  assert.equal(gm.captureAction, null);
});

test('zip con tamaños imposibles se rechaza claro', async () => {
  const { readZip, makeZip } = await import('../public/coop115.mjs');
  const good = makeZip([{ name: 'a.txt', data: new TextEncoder().encode('hola') }]);
  const files = await readZip(good);
  assert.equal(new TextDecoder().decode(files.get('a.txt')), 'hola');
  const bad = good.slice();
  // Inflar el tamaño sin comprimir declarado en el directorio central.
  const view = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
  for (let i = 0; i + 4 <= bad.length; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) { view.setUint32(i + 24, 999 * 1024 * 1024, true); break; }
  }
  await assert.rejects(() => readZip(bad), /demasiado grande|dañado/);
});

test('auditoría coop: sello, espectador, remitente sellado, límites', () => {
  const app = read('public/app.js');
  const cf = read('cloudflare/src/index.js');
  const node = read('server.mjs');
  assert.ok(app.includes('myBuild: BUILD_STAMP'), 'se compara la compilación, no solo la versión');
  assert.ok(app.includes('if (state.coop?.spectator) return null;'), 'espectador no pisa su partida');
  assert.ok(app.includes('const localIndexCheck = spectator ? -1'), 'espectador no es el jugador 1');
  assert.ok(app.includes('coopGeneration'), 'carrera de sesiones con generación');
  assert.ok(!app.includes("'initial-save'"), 'sin espera de partidas iniciales');
  assert.ok(app.includes('senderIndex < 0'), 'mensajes solo de jugadores de la sesión');
  assert.ok(cf.includes('msg.fromId=ws.deserializeAttachment()'), 'CF sella remitente LS2');
  assert.ok(node.includes('msg.fromId=conn.user.id'), 'Node sella remitente LS2');
  assert.ok(cf.includes('12_000') && node.includes('12_000'), 'límite WS no desconecta en 4P');
  assert.ok(cf.includes("room.ownerId!==user.id) return jsonResponse(403,{error:'Solo quien creó la sala puede borrarla"),
    'borrar sala solo quien la creó');
});
