/**
 * End-to-End Cross-Zone Delivery Simulation Tests
 * Simulates 3 real offline scenarios over an in-memory Mock Radio Bus:
 *  1. Near Zone (1-Hop Direct BLE with E2EE)
 *  2. Adjacent Zone (Multi-Hop Relay Chain: A -> Relay R -> C, ciphertext untouched)
 *  3. Far Zone (Cross-Province Offline via Data Mule Store-and-Forward: BKK -> CNX, Hop Freeze + Delivery Receipt)
 */
import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../src/core/auth/AuthManager';
import { CipherEngine } from '../../src/core/crypto/CipherEngine';
import { ChatMessageManager } from '../../src/core/state/ChatMessageStore';
import { NativeBridgeDispatcher } from '../../src/core/native/NativeBridgeDispatcher';
import { PacketSerializer } from '../../src/core/protocol/PacketSerializer';
import { HopGovernance } from '../../src/core/dtn/HopGovernance';
import { H3GridEngine } from '../../src/core/spatial/H3GridEngine';
import { SosRadarEngine } from '../../src/core/spatial/SosRadarEngine';

function createNodeProfile(displayName: string) {
  const keyPair = CipherEngine.generateKeyPair();
  const hash = CipherEngine.computeKeyHash(keyPair.publicKey);
  const nodeId = Array.from(hash).map((b) => b.toString(16).padStart(2, '0')).join('');
  const shortId = `#${nodeId.slice(0, 4).toUpperCase()}`;
  return {
    nodeId,
    shortId,
    keyPair,
    role: new AuthManager().getProfile().role,
    displayName
  };
}

describe('Cross-Zone Delivery Simulation (Near, Adjacent & Far Zones)', () => {
  it('Near Zone: 1-Hop direct BLE encrypted delivery within same/adjacent block (~150m)', () => {
    const alicePos = { lat: 13.7563, lng: 100.5018 };
    const bobPos = { lat: 13.7575, lng: 100.5025 };
    const distMeters = SosRadarEngine.calculateDistanceMeters(alicePos.lat, alicePos.lng, bobPos.lat, bobPos.lng);
    expect(distMeters).toBeLessThan(300);

    const origProfile = new AuthManager().getProfile();
    const dispatcher = NativeBridgeDispatcher.getInstance();
    const origTx = dispatcher.transmitRadioPacket.bind(dispatcher);

    const alice = createNodeProfile('Alice-Near');
    const bob = createNodeProfile('Bob-Near');
    const bus: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      bus.push(bytes);
      return true;
    };

    try {
      AuthManager.setCachedProfile(alice);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bob.shortId, bob.keyPair.publicKey);

      const secret = 'อยู่หน้าตึกเดียวกันครับ เจอกันเลย';
      expect(aliceChat.sendDirectMessage(bob.shortId, secret)).toBe(true);
      expect(bus.length).toBe(1);

      // Wire bytes must be encrypted
      expect(new TextDecoder('utf-8', { fatal: false }).decode(bus[0])).not.toContain(secret);

      // Bob receives directly (1 Hop)
      AuthManager.setCachedProfile(bob);
      const bobChat = new ChatMessageManager();
      bobChat.registerPeerPublicKey(alice.shortId, alice.keyPair.publicKey);
      bobChat.handleIncomingRadioPacket(bus[0], -56);

      let bobInbox: any[] = [];
      bobChat.getDirectMessagesStore().subscribe((m) => { bobInbox = m; })();
      const msg = bobInbox.find((m) => m.text === secret);
      expect(msg).toBeDefined();
      expect(msg.hops).toBe('1 Hop 🔒');
    } finally {
      AuthManager.setCachedProfile(origProfile);
      (dispatcher as any).transmitRadioPacket = origTx;
    }
  });

  it('Adjacent Zone: Multi-Hop Relay (A -> Relay R -> C) where relay forwards ciphertext without reading it', () => {
    const origProfile = new AuthManager().getProfile();
    const dispatcher = NativeBridgeDispatcher.getInstance();
    const origTx = dispatcher.transmitRadioPacket.bind(dispatcher);

    const alice = createNodeProfile('Alice-ZoneA');
    const relay = createNodeProfile('Relay-Mid');
    const carol = createNodeProfile('Carol-ZoneB');

    const transmitted: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      transmitted.push(bytes);
      return true;
    };

    try {
      // 1. Alice (Zone A) sends E2EE direct message to Carol (Zone B, out of Alice's range)
      AuthManager.setCachedProfile(alice);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(carol.shortId, carol.keyPair.publicKey);

      const secret = 'โซน A ปลอดภัยดี ส่งต่อให้โซน B ด้วย';
      expect(aliceChat.sendDirectMessage(carol.shortId, secret)).toBe(true);
      const hop1Wire = transmitted.shift()!;

      // 2. Relay R receives hop1Wire (NOT addressed to R, R does NOT have keys)
      AuthManager.setCachedProfile(relay);
      const relayChat = new ChatMessageManager();
      relayChat.setRelayJitterEnabled(false);

      let relayInboxBefore = 0;
      relayChat.getDirectMessagesStore().subscribe((m) => { relayInboxBefore = m.length; })();

      relayChat.handleIncomingRadioPacket(hop1Wire, -67);
      relayChat.handleIncomingRadioPacket(hop1Wire, -67); // duplicate copy

      let relayInboxAfter = 0;
      relayChat.getDirectMessagesStore().subscribe((m) => { relayInboxAfter = m.length; })();
      expect(relayInboxAfter).toBe(relayInboxBefore); // Must NOT appear in Relay's inbox
      expect(transmitted.length).toBe(1); // Relayed EXACTLY once despite duplicate

      const hop2Wire = transmitted.shift()!;
      const hop2Packet = PacketSerializer.deserialize(hop2Wire);
      expect(hop2Packet.header.ttlHops).toBe(3); // Decremented 4 -> 3
      expect(hop2Packet.header.flags & ChatMessageManager.E2EE_FLAG_BIT).toBe(ChatMessageManager.E2EE_FLAG_BIT);
      expect(new TextDecoder('utf-8', { fatal: false }).decode(hop2Wire)).not.toContain(secret);

      // 3. Carol (Zone B) receives relayed packet from R and decrypts
      AuthManager.setCachedProfile(carol);
      const carolChat = new ChatMessageManager();
      carolChat.registerPeerPublicKey(alice.shortId, alice.keyPair.publicKey);
      carolChat.handleIncomingRadioPacket(hop2Wire, -63);

      let carolInbox: any[] = [];
      carolChat.getDirectMessagesStore().subscribe((m) => { carolInbox = m; })();
      const msg = carolInbox.find((m) => m.text === secret);
      expect(msg).toBeDefined();
      expect(msg.hops).toBe('2 Hops 🔒');
    } finally {
      AuthManager.setCachedProfile(origProfile);
      (dispatcher as any).transmitRadioPacket = origTx;
    }
  });

  it('Far Zone: Cross-Province Offline Data Mule (Bangkok -> Chiang Mai, >500km) with Hop Freeze & Delivery Receipt', () => {
    const bkk = { lat: 13.7563, lng: 100.5018 };
    const cnx = { lat: 18.7883, lng: 98.9853 };
    const bkkH3 = H3GridEngine.coordToH3(bkk.lat, bkk.lng, 9);
    const cnxH3 = H3GridEngine.coordToH3(cnx.lat, cnx.lng, 9);
    expect(bkkH3).not.toBe(cnxH3);
    expect(SosRadarEngine.calculateDistanceMeters(bkk.lat, bkk.lng, cnx.lat, cnx.lng)).toBeGreaterThan(500_000);

    const origProfile = new AuthManager().getProfile();
    const dispatcher = NativeBridgeDispatcher.getInstance();
    const origTx = dispatcher.transmitRadioPacket.bind(dispatcher);

    const senderBkk = createNodeProfile('Sender-BKK');
    const recipientCnx = createNodeProfile('Recipient-CNX');
    const emitted: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      emitted.push(bytes);
      return true;
    };

    try {
      // 1. Sender in Bangkok sends E2EE message to Recipient in Chiang Mai (completely offline & unreachable)
      AuthManager.setCachedProfile(senderBkk);
      const senderChat = new ChatMessageManager();
      senderChat.registerPeerPublicKey(recipientCnx.shortId, recipientCnx.keyPair.publicKey);

      const secret = 'ส่งจากกรุงเทพฯ ฝากรถกู้ภัยไปเชียงใหม่';
      expect(senderChat.sendDirectMessage(recipientCnx.shortId, secret)).toBe(true);

      const bundleStore = senderChat.getBundleStore();
      const bundles = bundleStore.getMissingBundlesForPeer(new Set());
      expect(bundles.length).toBeGreaterThanOrEqual(1);
      const muleBundle = bundles[bundles.length - 1];
      expect(muleBundle.expiresAt - muleBundle.createdAt).toBe(HopGovernance.getExtendedTtl(false)); // 7 days retention

      // 2. Data Mule carries bundle across provinces (3 transit checkpoints) with Hop Freeze engaged
      emitted.length = 0;
      const initialHops = muleBundle.hopCount;
      for (let checkpoint = 0; checkpoint < 3; checkpoint++) {
        senderChat.flushPendingBundles(true);
      }
      expect(muleBundle.isHopFrozen).toBe(true);
      expect(muleBundle.hopCount).toBe(initialHops); // Never expired during transit!
      expect(emitted.length).toBeGreaterThanOrEqual(3);

      // 3. Mule arrives within BLE range of Recipient in Chiang Mai
      const deliveredWire = emitted[emitted.length - 1];
      AuthManager.setCachedProfile(recipientCnx);
      const recipientChat = new ChatMessageManager();
      recipientChat.registerPeerPublicKey(senderBkk.shortId, senderBkk.keyPair.publicKey);
      recipientChat.handleIncomingRadioPacket(deliveredWire, -60);

      let cnxInbox: any[] = [];
      recipientChat.getDirectMessagesStore().subscribe((m) => { cnxInbox = m; })();
      const received = cnxInbox.find((m) => m.text === secret);
      expect(received).toBeDefined();
      expect(received.hops).toContain('🔒');

      // 4. Delivery receipt clears bundle so it stops propagating
      expect(senderChat.markBundleDelivered(muleBundle.id)).toBe(true);
      expect(bundleStore.getBundle(muleBundle.id)).toBeUndefined();
    } finally {
      AuthManager.setCachedProfile(origProfile);
      (dispatcher as any).transmitRadioPacket = origTx;
    }
  });
});
