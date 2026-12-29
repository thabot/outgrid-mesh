/**
 * Real Multi-Hop Relay, Neighbor Gossip & DTN Store-and-Forward Integration Tests
 * Verifies Round 2 (Phase 6 & Phase 7) wired directly into ChatMessageStore & PeerDiscoveryStore
 */
import { describe, expect, it } from 'bun:test';
import { PacketSerializer } from '../../../src/core/protocol/PacketSerializer';
import { TOG_MAGIC, TOGPacketType, TOGPriority, H3Direction } from '../../../src/core/protocol/TOGPacket';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';
import { PeerDiscoveryStoreManager } from '../../../src/core/state/PeerDiscoveryStore';
import { NativeBridgeDispatcher } from '../../../src/core/native/NativeBridgeDispatcher';
import { AuthManager } from '../../../src/core/auth/AuthManager';
import { HopGovernance } from '../../../src/core/dtn/HopGovernance';
import { BundleStore } from '../../../src/core/dtn/BundleStore';

function hexTo8Bytes(hex4: string): Uint8Array {
  const padded = hex4.padEnd(16, '0').slice(0, 16);
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe('Round 2: Multi-Hop Relay Integration (ChatMessageStore)', () => {
  it('should relay packets addressed to another node with ttlHops decremented and without showing in local inbox', () => {
    const relay = new ChatMessageManager();
    relay.setRelayJitterEnabled(false);

    const dispatcher = NativeBridgeDispatcher.getInstance();
    const originalTx = dispatcher.transmitRadioPacket.bind(dispatcher);
    const transmitted: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      transmitted.push(bytes);
      return true;
    };

    try {
      let inboxBefore = 0;
      relay.getDirectMessagesStore().subscribe((m) => { inboxBefore = m.length; })();

      // Packet from #AAAA to #CCCC (NOT for relay node)
      const text = 'SOS ข้ามตึก ทดสอบ Multi-Hop';
      const payload = new TextEncoder().encode(text);
      const wire = PacketSerializer.serialize({
        header: {
          magic: TOG_MAGIC,
          version: 1,
          packetType: TOGPacketType.DIRECT_CHAT,
          ttlHops: 4,
          priority: TOGPriority.NORMAL,
          flags: 0,
          reserved: 0
        },
        messageId: 990001n,
        senderPubkeyHash: hexTo8Bytes('AAAA'),
        recipientHash: hexTo8Bytes('CCCC'),
        targetH3Index: 0n,
        payloadLength: payload.length,
        payload
      });

      // Deliver 3 duplicate copies — should relay EXACTLY once
      relay.handleIncomingRadioPacket(wire, -68);
      relay.handleIncomingRadioPacket(wire, -68);
      relay.handleIncomingRadioPacket(wire, -68);

      let inboxAfter = 0;
      relay.getDirectMessagesStore().subscribe((m) => { inboxAfter = m.length; })();
      expect(inboxAfter).toBe(inboxBefore); // Relay node must NOT display foreign direct chat
      expect(transmitted.length).toBe(1);

      const relayedPacket = PacketSerializer.deserialize(transmitted[0]);
      expect(relayedPacket.header.ttlHops).toBe(3); // Decremented 4 -> 3
      expect(new TextDecoder('utf-8').decode(relayedPacket.payload)).toBe(text);
    } finally {
      (dispatcher as any).transmitRadioPacket = originalTx;
    }
  });

  it('should NOT relay packets when ttlHops is 1 (loop prevention)', () => {
    const relay = new ChatMessageManager();
    relay.setRelayJitterEnabled(false);

    const dispatcher = NativeBridgeDispatcher.getInstance();
    const originalTx = dispatcher.transmitRadioPacket.bind(dispatcher);
    const transmitted: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      transmitted.push(bytes);
      return true;
    };

    try {
      const payload = new TextEncoder().encode('final hop packet');
      const wire = PacketSerializer.serialize({
        header: {
          magic: TOG_MAGIC,
          version: 1,
          packetType: TOGPacketType.DIRECT_CHAT,
          ttlHops: 1,
          priority: TOGPriority.NORMAL,
          flags: 0,
          reserved: 0
        },
        messageId: 990002n,
        senderPubkeyHash: hexTo8Bytes('AAAA'),
        recipientHash: hexTo8Bytes('CCCC'),
        targetH3Index: 0n,
        payloadLength: payload.length,
        payload
      });

      relay.handleIncomingRadioPacket(wire, -70);
      expect(transmitted.length).toBe(0);
    } finally {
      (dispatcher as any).transmitRadioPacket = originalTx;
    }
  });

  it('should enqueue unreachable direct messages in DTN BundleStore and freeze hops when carried by Data Mule', () => {
    const node = new ChatMessageManager();
    const store = node.getBundleStore();
    expect(store).toBeInstanceOf(BundleStore);

    const sent = node.sendDirectMessage('#D00D', 'Cross-block offline test');
    expect(sent).toBe(true);

    const pending = store.getMissingBundlesForPeer(new Set());
    expect(pending.length).toBeGreaterThanOrEqual(1);
    const bundle = pending[pending.length - 1];
    expect(bundle.id).toMatch(/^bundle-/);

    const beforeHops = bundle.hopCount;
    node.flushPendingBundles(true); // Carried by Data Mule -> Hop Freeze!
    expect(bundle.isHopFrozen).toBe(true);
    expect(bundle.hopCount).toBe(beforeHops);

    // Confirm extended TTL is 7 days for chat
    expect(bundle.expiresAt - bundle.createdAt).toBe(HopGovernance.getExtendedTtl(false));

    // Delivery receipt removes bundle from pending queue
    expect(node.markBundleDelivered(bundle.id)).toBe(true);
    expect(store.getBundle(bundle.id)).toBeUndefined();
  });
});

describe('Round 2: Neighbor Gossip Integration (PeerDiscoveryStore)', () => {
  it('should ingest chirp.neighbors as 2+ hop indirect peers without overwriting fresh direct 1-hop peers', () => {
    const manager = new PeerDiscoveryStoreManager();
    manager.setUserLocation(13.7563, 100.5018);

    // Add a fresh direct 1-hop peer #1111
    const directChirp = PacketSerializer.serializePresenceChirp({
      hopCount: 1,
      ourShortNodeId: 0x1111,
      batteryLevel: 5,
      isCharging: false,
      statusFlags: 0,
      ourH3Index: 0,
      radioCapabilities: 0x0a,
      neighbors: []
    });
    manager.processIncomingPacket(directChirp, -55);

    // Neighbor #2222 gossips about #1111 (stale/indirect) and #3333 (new indirect)
    const gossipChirp = PacketSerializer.serializePresenceChirp({
      hopCount: 1,
      ourShortNodeId: 0x2222,
      batteryLevel: 4,
      isCharging: false,
      statusFlags: 0,
      ourH3Index: 0,
      radioCapabilities: 0x0a,
      neighbors: [
        { shortNodeId: 0x1111, direction: H3Direction.NORTH, batteryLevel: 1, rssiTier: 0 },
        { shortNodeId: 0x3333, direction: H3Direction.SOUTH_EAST, batteryLevel: 3, rssiTier: 1 }
      ]
    });
    manager.processIncomingPacket(gossipChirp, -65);

    let peer1111: any = null;
    let peer3333: any = null;
    manager.getStore().subscribe((m) => {
      peer1111 = m.get('#1111');
      peer3333 = m.get('#3333');
    })();

    // Fresh direct 1-hop peer #1111 must NOT be overwritten
    expect(peer1111.hasRealSignal).toBe(true);
    expect(peer1111.batteryBars).toBe(5);

    // Indirect peer #3333 must be added from gossip
    expect(peer3333).toBeDefined();
    expect(peer3333.isIndirect).toBe(true);
    expect(peer3333.hasRealSignal).toBe(false);
  });

  it('should cap gossip neighbors at 5 per frame and rotate via round-robin', () => {
    const manager = new PeerDiscoveryStoreManager();
    for (let i = 1; i <= 7; i++) {
      const chirp = PacketSerializer.serializePresenceChirp({
        hopCount: 1,
        ourShortNodeId: 0x5000 + i,
        batteryLevel: 4,
        isCharging: false,
        statusFlags: 0,
        ourH3Index: 0,
        radioCapabilities: 0x0a,
        neighbors: []
      });
      manager.processIncomingPacket(chirp, -60 - i);
    }

    const batch1 = manager.selectGossipNeighbors(5);
    const batch2 = manager.selectGossipNeighbors(5);
    expect(batch1.length).toBe(5);
    expect(batch2.length).toBe(5);

    const combined = new Set([...batch1, ...batch2].map((n) => n.shortNodeId));
    expect(combined.size).toBeGreaterThanOrEqual(7);
  });
});
