import { describe, expect, it } from 'vitest';
import {
  MESSAGE_TYPES,
  PROTOCOL_VERSION,
  ChunkReassembler,
  MessageDeduplicator,
  base64ToUint8,
  createEnvelope,
  encodeForDataChannel,
  uint8ToBase64,
  validateProtocolMessage,
} from '../../src/collaboration/message-protocol.js';

describe('message-protocol', () => {
  it('round-trips binary payloads via base64', () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const encoded = uint8ToBase64(sample);
    const decoded = base64ToUint8(encoded);
    expect(Array.from(decoded)).toEqual(Array.from(sample));
  });

  it('validates well-formed yjs-update envelopes and rejects bad payloads', () => {
    const bytes = new Uint8Array([10, 20, 30]);
    const ok = createEnvelope(MESSAGE_TYPES.YJS_UPDATE, 'peer_alpha1', uint8ToBase64(bytes));
    const checkOk = validateProtocolMessage(ok);
    expect(checkOk.valid).toBe(true);
    expect(Array.from(checkOk.bytes)).toEqual([10, 20, 30]);

    expect(validateProtocolMessage({ ...ok, v: 99 }).valid).toBe(false);
    expect(validateProtocolMessage({ ...ok, senderId: '!' }).valid).toBe(false);
    expect(validateProtocolMessage({ ...ok, payload: 12345 }).valid).toBe(false);
    expect(validateProtocolMessage({ v: PROTOCOL_VERSION, type: 'evil' }).valid).toBe(false);
  });

  it('validates awareness sender spoofing and cursor finiteness', () => {
    const valid = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_alpha1', {
      peerId: 'peer_alpha1',
      name: 'Guest A',
      color: '#2563eb',
      cursor: { x: 100, y: 200 },
    });
    expect(validateProtocolMessage(valid).valid).toBe(true);

    const spoofed = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_alpha1', {
      peerId: 'peer_other2',
      name: 'Spoofer',
      color: '#2563eb',
      cursor: { x: 10, y: 20 },
    });
    expect(validateProtocolMessage(spoofed).valid).toBe(false);

    const badCursor = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_alpha1', {
      peerId: 'peer_alpha1',
      name: 'Guest A',
      color: '#2563eb',
      cursor: { x: Number.NaN, y: 20 },
    });
    expect(validateProtocolMessage(badCursor).valid).toBe(false);
  });

  it('chunks and reassembles large payloads across DataChannel frames', () => {
    const largeBytes = new Uint8Array(25000);
    for (let i = 0; i < largeBytes.length; i += 1) {
      largeBytes[i] = i % 251;
    }
    const envelope = createEnvelope(
      MESSAGE_TYPES.SYNC_STEP_2,
      'peer_sender1',
      uint8ToBase64(largeBytes),
    );
    const frames = encodeForDataChannel(envelope, 5000);
    expect(frames.length).toBeGreaterThan(1);

    const reassembler = new ChunkReassembler();
    let result = null;
    for (const frame of frames) {
      const parsed = JSON.parse(frame);
      expect(validateProtocolMessage(parsed).valid).toBe(true);
      result = reassembler.ingest(parsed);
    }

    expect(result.complete).toBe(true);
    expect(result.message.msgId).toBe(envelope.msgId);
    const restored = base64ToUint8(result.message.payload);
    expect(Array.from(restored)).toEqual(Array.from(largeBytes));
  });

  it('deduplicates repeated message IDs with bounded memory', () => {
    const dedupe = new MessageDeduplicator(3);
    expect(dedupe.markAndCheck('msg_1')).toBe(false);
    expect(dedupe.markAndCheck('msg_1')).toBe(true);
    expect(dedupe.markAndCheck('msg_2')).toBe(false);
    expect(dedupe.markAndCheck('msg_3')).toBe(false);
    expect(dedupe.markAndCheck('msg_4')).toBe(false);
    // msg_1 evicted after capacity 3 exceeded
    expect(dedupe.markAndCheck('msg_1')).toBe(false);
  });
});
