import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeLinkFrame, encodeLinkFrame, linkSocketUrl } from '../public/link-client.mjs';

test('trama link v1: ida y vuelta multiplayer', () => {
  const packet = new Uint8Array([0x43, 0x4c, 1, 2, 7, 0, 0, 0, 0x34, 0x12, 0xff, 0xff]);
  const frame = decodeLinkFrame(encodeLinkFrame(42, packet));
  assert.equal(frame.type, 'data');
  assert.equal(frame.sequence, 42);
  assert.deepEqual(frame.packet, packet);
});

test('URL del canal link sin token en la URL', () => {
  assert.equal(linkSocketUrl('ABC234', 'https://example.com'), 'wss://example.com/api/rooms/ABC234/link');
  assert.equal(linkSocketUrl('ABC234', 'http://localhost:4173'), 'ws://localhost:4173/api/rooms/ABC234/link');
});
