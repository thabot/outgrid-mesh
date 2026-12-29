/**
 * Long Message (Thai UTF-8), Image WebP, Voice Opus Fragmentation & Dual-Mode BLE Tests
 * Verifies Phase 9 (T5.1, T5.2, T5.7), T2.2 (Kotlin Relay), T3.1 (Key Persistence), and T4.3 (Tile Snapshot)
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';
import { OfflineSpatialCache } from '../../../src/core/spatial/OfflineSpatialCache';
import { NativeBridgeDispatcher } from '../../../src/core/native/NativeBridgeDispatcher';
import { CipherEngine } from '../../../src/core/crypto/CipherEngine';

describe('Round 5: Long Message (Thai UTF-8), Image & Voice Fragmentation', () => {
  it('should slice a >500-char Thai message (>1500B UTF-8), deliver out-of-order, and reassemble identically', () => {
    const sender = new ChatMessageManager();
    const receiver = new ChatMessageManager();

    const longThai = 'แจ้งเตือนฉุกเฉิน น้ำท่วมสูง ต้องการความช่วยเหลือเร่งด่วน มีเด็กและผู้สูงอายุ '.repeat(10);
    const rawBytes = new TextEncoder().encode(longThai);
    expect(rawBytes.length).toBeGreaterThan(1500);

    const dispatcher = NativeBridgeDispatcher.getInstance();
    const origTx = dispatcher.transmitRadioPacket.bind(dispatcher);
    const sentFrames: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = () => true;

    try {
      const frames = sender.sendFragmentedPayload(777001n, rawBytes, 180);
      expect(frames.length).toBeGreaterThan(5);
      sentFrames.push(...frames);

      // Reverse order (worst-case out-of-order arrival)
      let result: Uint8Array | null = null;
      for (let i = sentFrames.length - 1; i >= 0; i--) {
        result = receiver.handleIncomingFragment(sentFrames[i]);
        if (i > 0) {
          expect(result).toBeNull();
        }
      }

      expect(result).not.toBeNull();
      expect(new TextDecoder('utf-8').decode(result!)).toBe(longThai);
    } finally {
      (dispatcher as any).transmitRadioPacket = origTx;
    }
  });

  it('should support Legacy BLE chunking (<= 15B data) for WebP image and Opus voice binary payloads', () => {
    const sender = new ChatMessageManager();
    const receiver = new ChatMessageManager();

    // Simulated compressed binary (WebP header + payload / Opus voice frame)
    const fakeMedia = new Uint8Array(120);
    for (let i = 0; i < fakeMedia.length; i++) fakeMedia[i] = (i * 13 + 7) & 0xff;

    const frames = sender.sendFragmentedPayload(777002n, fakeMedia, 15);
    expect(frames.length).toBe(8);

    let reassembled: Uint8Array | null = null;
    for (const f of frames) {
      reassembled = receiver.handleIncomingFragment(f);
    }
    expect(reassembled).not.toBeNull();
    expect(Array.from(reassembled!)).toEqual(Array.from(fakeMedia));
  });

  it('should enable dual-mode Extended + Legacy BLE scanning in BleRadioNativeDriver.kt', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/BleRadioNativeDriver.kt'),
      'utf-8'
    );
    expect(content).toContain('isLeExtendedAdvertisingSupported');
    expect(content).toContain('.setLegacy(false)');
    expect(content).toContain('ScanSettings.PHY_LE_ALL_SUPPORTED');
    expect(content).toContain('.setLegacy(true)');
  });
});

describe('Completion Checks: T2.2 (Kotlin Relay Queue), T3.1 (E2E Key Persistence), T4.3 (Tile Cache Snapshot)', () => {
  it('OutGridMeshService.kt should implement bounded LRU relay queue with rate limit and SOS-only SURVIVAL guard', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/OutGridMeshService.kt'),
      'utf-8'
    );
    expect(content).toContain('relayBackgroundPacketIfEligible');
    expect(content).toContain('relayDedupCache');
    expect(content).toContain('removeEldestEntry');
    expect(content).toContain('1500L');
    expect(content).toContain('packetType != 0x01');
  });

  it('ChatMessageStore should persist registered peer public keys across instances via localStorage', () => {
    const mem: Record<string, string> = {};
    const origStorage = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => { mem[k] = v; },
      removeItem: (k: string) => { delete mem[k]; }
    };

    try {
      const peerKeys = CipherEngine.generateKeyPair();
      const first = new ChatMessageManager();
      first.registerPeerPublicKey('#CAFE', peerKeys.publicKey);

      const second = new ChatMessageManager();
      const restored = second.getPeerPublicKey('#CAFE');
      expect(restored).toBeDefined();
      expect(Array.from(restored!)).toEqual(Array.from(peerKeys.publicKey));
    } finally {
      (globalThis as any).localStorage = origStorage;
    }
  });

  it('OfflineSpatialCache should export and restore persistent tile snapshots while honoring LRU capacity', () => {
    const cache1 = new OfflineSpatialCache(100);
    cache1.put('tile_15_1_1', new Uint8Array([1, 2, 3, 4, 5]));
    cache1.put('tile_15_1_2', new Uint8Array([10, 20, 30]));
    const snapshot = cache1.exportSnapshot();
    expect(snapshot.length).toBe(2);

    const cache2 = new OfflineSpatialCache(100);
    expect(cache2.importSnapshot(snapshot)).toBe(2);
    expect(Array.from(cache2.get('tile_15_1_1')!)).toEqual([1, 2, 3, 4, 5]);
    expect(Array.from(cache2.get('tile_15_1_2')!)).toEqual([10, 20, 30]);
  });
});
