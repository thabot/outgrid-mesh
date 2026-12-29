/**
 * Real E2E Encryption Integration Tests (Round 3 - Phase 8)
 * Verifies X25519 + HKDF-SHA256 + AES-256-GCM wired directly into ChatMessageStore
 */
import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/core/auth/AuthManager';
import { CipherEngine } from '../../../src/core/crypto/CipherEngine';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';
import { PacketSerializer } from '../../../src/core/protocol/PacketSerializer';
import { NativeBridgeDispatcher } from '../../../src/core/native/NativeBridgeDispatcher';

describe('Round 3: E2E Encryption Integration (ChatMessageStore)', () => {
  it('should encrypt direct messages on wire when peer public key is registered and decrypt on recipient', () => {
    const aliceKeys = CipherEngine.generateKeyPair();
    const bobKeys = CipherEngine.generateKeyPair();
    const bobNodeId = Array.from(CipherEngine.computeKeyHash(bobKeys.publicKey))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const bobShort = `#${bobNodeId.slice(0, 4).toUpperCase()}`;

    const origProfile = new AuthManager().getProfile();
    const aliceProfile = {
      nodeId: Array.from(CipherEngine.computeKeyHash(aliceKeys.publicKey))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join(''),
      keyPair: aliceKeys,
      role: origProfile.role,
      displayName: 'Alice'
    };

    const dispatcher = NativeBridgeDispatcher.getInstance();
    const origTx = dispatcher.transmitRadioPacket.bind(dispatcher);
    const transmitted: Uint8Array[] = [];
    (dispatcher as any).transmitRadioPacket = (bytes: Uint8Array) => {
      transmitted.push(bytes);
      return true;
    };

    try {
      AuthManager.setCachedProfile(aliceProfile);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bobShort, bobKeys.publicKey);

      const secretMsg = 'ลับสุดยอด ปลอดภัยไหม';
      expect(aliceChat.sendDirectMessage(bobShort, secretMsg)).toBe(true);
      expect(transmitted.length).toBe(1);

      // Wire bytes must NOT contain plaintext secret!
      const rawWireStr = new TextDecoder('utf-8', { fatal: false }).decode(transmitted[0]);
      expect(rawWireStr).not.toContain(secretMsg);

      const wirePacket = PacketSerializer.deserialize(transmitted[0]);
      expect(wirePacket.header.flags & ChatMessageManager.E2EE_FLAG_BIT).toBe(ChatMessageManager.E2EE_FLAG_BIT);

      // Bob receives & decrypts successfully
      const bobProfile = {
        nodeId: bobNodeId,
        keyPair: bobKeys,
        role: origProfile.role,
        displayName: 'Bob'
      };
      AuthManager.setCachedProfile(bobProfile);
      const bobChat = new ChatMessageManager();
      const aliceShort = `#${aliceProfile.nodeId.slice(0, 4).toUpperCase()}`;
      bobChat.registerPeerPublicKey(aliceShort, aliceKeys.publicKey);

      bobChat.handleIncomingRadioPacket(transmitted[0], -58);

      let bobMsgs: any[] = [];
      bobChat.getDirectMessagesStore().subscribe((m) => { bobMsgs = m; })();
      const received = bobMsgs.find((m) => m.text === secretMsg);
      expect(received).toBeDefined();
      expect(received.hops).toContain('🔒');
    } finally {
      AuthManager.setCachedProfile(origProfile);
      (dispatcher as any).transmitRadioPacket = origTx;
    }
  });
});
