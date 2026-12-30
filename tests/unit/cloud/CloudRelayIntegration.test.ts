/**
 * Hybrid Zero-Knowledge Cloud Relay Integration Tests (Hardened)
 * Verifies offline guard, E2EE-only upload policy, delete-token protection, and E2EE downlink
 */
import { describe, expect, it } from 'bun:test';
import { ApiConfig } from '../../../src/core/network/ApiConfig';
import { CloudRelayClient, type ICloudRelayEnvelope } from '../../../src/core/network/CloudRelayClient';
import { CipherEngine } from '../../../src/core/crypto/CipherEngine';
import { AuthManager } from '../../../src/core/auth/AuthManager';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';

function createMockRelayFetch() {
  const store = new Map<string, ICloudRelayEnvelope & { deleteToken: string }>();
  let callCount = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callCount++;
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname === '/relay/bundles' && method === 'POST') {
      const env = JSON.parse(String(init?.body)) as ICloudRelayEnvelope;
      const deleteToken = `tok_${env.bundleId}_secret_123456`;
      store.set(env.bundleId, { ...env, deleteToken });
      return new Response(JSON.stringify({ ok: true, bundleId: env.bundleId, deleteToken }), { status: 201 });
    }

    if (url.pathname === '/relay/bundles' && method === 'GET') {
      const recipient = (url.searchParams.get('recipient') || '').toUpperCase();
      const bundles = Array.from(store.values())
        .filter((b) => b.recipientShortId === recipient)
        .map(({ deleteToken: _hidden, ...pub }) => pub);
      return new Response(JSON.stringify({ bundles }), { status: 200 });
    }

    if (url.pathname.startsWith('/relay/bundles/') && method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.replace('/relay/bundles/', ''));
      const headers = new Headers(init?.headers);
      const token = headers.get('X-Delete-Token') || '';
      const existing = store.get(id);
      if (!existing) return new Response(JSON.stringify({ ok: true, deleted: 0 }), { status: 200 });
      if (!token) return new Response(JSON.stringify({ error: 'Missing X-Delete-Token' }), { status: 401 });
      if (token !== existing.deleteToken) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
      store.delete(id);
      return new Response(JSON.stringify({ ok: true, deleted: 1 }), { status: 200 });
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

describe('Hybrid Zero-Knowledge Cloud Relay Integration (Hardened)', () => {
  it('should make ZERO network requests when offline (isOnline = false)', async () => {
    const { mockFetch, getCallCount } = createMockRelayFetch();
    const relay = new CloudRelayClient(new ApiConfig(), mockFetch);
    const chat = new ChatMessageManager();
    chat.setCloudRelayClient(relay);

    const result = await chat.syncCloudRelay(false);
    expect(result).toEqual({ uploaded: 0, downloaded: 0, sentP2p: 0 });
    expect(getCallCount()).toBe(0);
  });

  it('should REFUSE to upload unencrypted plaintext direct chats to public Cloud Relay', async () => {
    const origProfile = new AuthManager().getProfile();
    const { mockFetch, store } = createMockRelayFetch();
    const alice = makeProfile('Alice-Plain');

    try {
      AuthManager.setCachedProfile(alice);
      const chat = new ChatMessageManager();
      chat.setCloudRelayClient(new CloudRelayClient(new ApiConfig(), mockFetch));

      // No peer key registered -> plaintext direct chat
      expect(chat.sendDirectMessage('#F00D', 'plaintext should never reach cloud')).toBe(true);
      const up = await chat.syncCloudRelay(true);
      expect(up.uploaded).toBe(0);
      expect(store.size).toBe(0);
    } finally {
      AuthManager.setCachedProfile(origProfile);
    }
  });

  it('should upload E2EE ciphertext, protect DELETE with X-Delete-Token, and deliver to Bob', async () => {
    const origProfile = new AuthManager().getProfile();
    const { mockFetch, store } = createMockRelayFetch();
    const apiConfig = new ApiConfig();

    const alice = makeProfile('Alice-BKK');
    const bob = makeProfile('Bob-CNX');

    try {
      // 1. Alice sends E2EE direct message
      AuthManager.setCachedProfile(alice);
      const aliceClient = new CloudRelayClient(apiConfig, mockFetch);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bob.shortId, bob.keyPair.publicKey);
      aliceChat.setCloudRelayClient(aliceClient);

      const secret = 'ข้อความข้ามจังหวัดผ่าน Cloud Relay';
      expect(aliceChat.sendDirectMessage(bob.shortId, secret)).toBe(true);

      const upRes = await aliceChat.syncCloudRelay(true);
      expect(upRes.uploaded).toBeGreaterThanOrEqual(1);
      const storedEnvelope = Array.from(store.values())[store.size - 1];
      expect(JSON.stringify(storedEnvelope)).not.toContain(secret);

      // 2. Unauthorized DELETE without token must be rejected (401)
      const strangerClient = new CloudRelayClient(apiConfig, mockFetch);
      expect(await strangerClient.acknowledgeBundle(storedEnvelope.bundleId, storedEnvelope.recipientShortId)).toBe(false);
      expect(store.has(storedEnvelope.bundleId)).toBe(true);

      // 3. Bob downloads and decrypts E2EE message
      AuthManager.setCachedProfile(bob);
      const bobChat = new ChatMessageManager();
      bobChat.registerPeerPublicKey(alice.shortId, alice.keyPair.publicKey);
      bobChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));

      const downRes = await bobChat.syncCloudRelay(true);
      expect(downRes.downloaded).toBe(1);

      let bobMsgs: any[] = [];
      bobChat.getDirectMessagesStore().subscribe((m) => { bobMsgs = m; })();
      const received = bobMsgs.find((m) => m.text === secret);
      expect(received).toBeDefined();
      expect(received.hops).toContain('🔒');

      // 4. Alice deletes with her valid delete token -> succeeds
      expect(await aliceClient.acknowledgeBundle(storedEnvelope.bundleId, storedEnvelope.recipientShortId)).toBe(true);
      expect(store.has(storedEnvelope.bundleId)).toBe(false);
    } finally {
      AuthManager.setCachedProfile(origProfile);
    }
  });
});
