/**
 * Hybrid Zero-Knowledge Cloud Relay Integration Tests
 * Verifies offline guard, E2EE uplink/downlink across provinces, and delivery ACK cleanup
 */
import { describe, expect, it } from 'bun:test';
import { ApiConfig } from '../../../src/core/network/ApiConfig';
import { CloudRelayClient, type ICloudRelayEnvelope } from '../../../src/core/network/CloudRelayClient';
import { CipherEngine } from '../../../src/core/crypto/CipherEngine';
import { AuthManager } from '../../../src/core/auth/AuthManager';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';

function createMockRelayFetch() {
  const store = new Map<string, ICloudRelayEnvelope>();
  let callCount = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callCount++;
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname === '/relay/bundles' && method === 'POST') {
      const env = JSON.parse(String(init?.body)) as ICloudRelayEnvelope;
      store.set(env.bundleId, env);
      return new Response(JSON.stringify({ ok: true, bundleId: env.bundleId }), { status: 201 });
    }

    if (url.pathname === '/relay/bundles' && method === 'GET') {
      const recipient = (url.searchParams.get('recipient') || '').toUpperCase();
      const bundles = Array.from(store.values()).filter((b) => b.recipientShortId === recipient);
      return new Response(JSON.stringify({ bundles }), { status: 200 });
    }

    if (url.pathname.startsWith('/relay/bundles/') && method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.replace('/relay/bundles/', ''));
      store.delete(id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { mockFetch, store, getCallCount: () => callCount };
}

function makeProfile(name: string) {
  const keyPair = CipherEngine.generateKeyPair();
  const hash = CipherEngine.computeKeyHash(keyPair.publicKey);
  const nodeId = Array.from(hash).map((b) => b.toString(16).padStart(2, '0')).join('');
  return {
    nodeId,
    shortId: `#${nodeId.slice(0, 4).toUpperCase()}`,
    keyPair,
    role: new AuthManager().getProfile().role,
    displayName: name
  };
}

describe('Hybrid Zero-Knowledge Cloud Relay Integration', () => {
  it('should make ZERO network requests when offline (isOnline = false)', async () => {
    const { mockFetch, getCallCount } = createMockRelayFetch();
    const relay = new CloudRelayClient(new ApiConfig(), mockFetch);
    const chat = new ChatMessageManager();
    chat.setCloudRelayClient(relay);

    const result = await chat.syncCloudRelay(false);
    expect(result).toEqual({ uploaded: 0, downloaded: 0 });
    expect(getCallCount()).toBe(0);
  });

  it('should upload E2EE ciphertext from Alice (BKK) to Cloud Relay, deliver to Bob (CNX), and delete on ACK', async () => {
    const origProfile = new AuthManager().getProfile();
    const { mockFetch, store } = createMockRelayFetch();
    const apiConfig = new ApiConfig();

    const alice = makeProfile('Alice-BKK');
    const bob = makeProfile('Bob-CNX');

    try {
      // 1. Alice sends E2EE direct message while Bob is far away
      AuthManager.setCachedProfile(alice);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bob.shortId, bob.keyPair.publicKey);
      aliceChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));

      const secret = 'ข้อความข้ามจังหวัดผ่าน Cloud Relay';
      expect(aliceChat.sendDirectMessage(bob.shortId, secret)).toBe(true);

      const upRes = await aliceChat.syncCloudRelay(true);
      expect(upRes.uploaded).toBeGreaterThanOrEqual(1);
      expect(store.size).toBeGreaterThanOrEqual(1);

      // Verify Zero-Knowledge: relay server must NEVER see plaintext secret
      const storedEnvelope = Array.from(store.values())[store.size - 1];
      expect(JSON.stringify(storedEnvelope)).not.toContain(secret);
      expect(storedEnvelope.recipientShortId).toBe(bob.shortId.replace('#', ''));

      // 2. Bob syncs with Cloud Relay, decrypts E2EE message, and acknowledges deletion
      AuthManager.setCachedProfile(bob);
      const bobChat = new ChatMessageManager();
      bobChat.registerPeerPublicKey(alice.shortId, alice.keyPair.publicKey);
      bobChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));

      const downRes = await bobChat.syncCloudRelay(true);
      expect(downRes.downloaded).toBe(1);
      expect(store.size).toBe(0); // Deleted after ACK!

      let bobMsgs: any[] = [];
      bobChat.getDirectMessagesStore().subscribe((m) => { bobMsgs = m; })();
      const received = bobMsgs.find((m) => m.text === secret);
      expect(received).toBeDefined();
      expect(received.hops).toContain('🔒');
    } finally {
      AuthManager.setCachedProfile(origProfile);
    }
  });
});
