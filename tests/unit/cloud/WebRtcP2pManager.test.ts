/**
 * WebRTC Signaling, DataChannel P2P, Symmetric NAT (TURN), and KV Fallback Tests
 */
import { describe, expect, it } from 'bun:test';
import { ApiConfig } from '../../../src/core/network/ApiConfig';
import { CloudRelayClient, type ICloudRelayEnvelope } from '../../../src/core/network/CloudRelayClient';
import { WebRtcSignalingClient, type IIceServerConfig, type ISignalingMessage } from '../../../src/core/network/WebRtcSignalingClient';
import {
  WebRtcP2pManager,
  type IDataChannelLike,
  type IPeerConnectionLike
} from '../../../src/core/network/WebRtcP2pManager';
import { CipherEngine } from '../../../src/core/crypto/CipherEngine';
import { AuthManager } from '../../../src/core/auth/AuthManager';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';

function createMockEdgeServer(turnServers?: IIceServerConfig[]) {
  const presence = new Map<string, { nodeId: string; h3TileId: string; lastSeen: number }>();
  const signals = new Map<string, ISignalingMessage[]>();
  const kvBundles = new Map<string, ICloudRelayEnvelope & { deleteToken: string }>();

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname === '/signal/ice-servers' && method === 'GET') {
      const iceServers: IIceServerConfig[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
      if (turnServers && turnServers.length > 0) {
        iceServers.push(...turnServers);
      }
      return new Response(
        JSON.stringify({ iceServers, turnConfigured: Boolean(turnServers?.length) }),
        { status: 200 }
      );
    }

    if (url.pathname === '/signal/presence' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      const id = String(body.nodeId).toUpperCase();
      presence.set(id, { nodeId: id, h3TileId: body.h3TileId || '0', lastSeen: Date.now() });
      return new Response(JSON.stringify({ ok: true, nodeId: id }), { status: 200 });
    }

    if (url.pathname === '/signal/presence' && method === 'GET') {
      const id = (url.searchParams.get('nodeId') || '').toUpperCase();
      const rec = presence.get(id);
      return new Response(
        JSON.stringify(rec ? { ...rec, online: true } : { nodeId: id, online: false }),
        { status: 200 }
      );
    }

    if (url.pathname === '/signal/send' && method === 'POST') {
      const msg = JSON.parse(String(init?.body)) as ISignalingMessage;
      const to = msg.toNodeId.toUpperCase();
      const box = signals.get(to) || [];
      box.push(msg);
      signals.set(to, box);
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }

    if (url.pathname === '/signal/poll' && method === 'GET') {
      const id = (url.searchParams.get('nodeId') || '').toUpperCase();
      const box = signals.get(id) || [];
      signals.delete(id);
      return new Response(JSON.stringify({ signals: box }), { status: 200 });
    }

    if (url.pathname === '/relay/bundles' && method === 'POST') {
      const env = JSON.parse(String(init?.body)) as ICloudRelayEnvelope;
      const deleteToken = `tok_${env.bundleId}_1234567890`;
      kvBundles.set(env.bundleId, { ...env, deleteToken });
      return new Response(JSON.stringify({ ok: true, bundleId: env.bundleId, deleteToken }), { status: 201 });
    }

    if (url.pathname === '/relay/bundles' && method === 'GET') {
      const recipient = (url.searchParams.get('recipient') || '').toUpperCase();
      const bundles = Array.from(kvBundles.values())
        .filter((b) => b.recipientShortId === recipient)
        .map(({ deleteToken: _h, ...pub }) => pub);
      return new Response(JSON.stringify({ bundles }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { mockFetch, presence, signals, kvBundles };
}

class MockDataChannel implements IDataChannelLike {
  public readyState = 'connecting';
  public binaryType = 'arraybuffer';
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((err: any) => void) | null = null;
  public onmessage: ((event: { data: any }) => void) | null = null;
  public remote: MockDataChannel | null = null;

  public open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  public send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 'open') throw new Error('Channel not open');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.remote?.onmessage?.({ data: bytes.slice().buffer });
  }

  public close(): void {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

function createFakePcPair(options?: { failIce?: boolean }) {
  const createdConfigs: Array<{ iceServers: IIceServerConfig[] }> = [];
  const pcs: Array<IPeerConnectionLike & { _channel?: MockDataChannel }> = [];

  const makeFactory = () => (config: { iceServers: IIceServerConfig[] }): IPeerConnectionLike => {
    createdConfigs.push(config);
    const pc: IPeerConnectionLike & { _channel?: MockDataChannel } = {
      connectionState: 'new',
      iceConnectionState: 'new',
      onicecandidate: null,
      ondatachannel: null,
      onconnectionstatechange: null,
      oniceconnectionstatechange: null,
      createDataChannel() {
        const ch = new MockDataChannel();
        pc._channel = ch;
        return ch;
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\no=fake-offer' };
      },
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0\r\no=fake-answer' };
      },
      async setLocalDescription() {
        // Emit one fake ICE candidate
        pc.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host' } });
      },
      async setRemoteDescription(desc) {
        if (desc?.type === 'offer') {
          const ch = new MockDataChannel();
          pc._channel = ch;
          pc.ondatachannel?.({ channel: ch });
        }
        if (desc?.type === 'answer') {
          if (options?.failIce) {
            pc.connectionState = 'failed';
            pc.iceConnectionState = 'failed';
            pc.oniceconnectionstatechange?.();
          } else {
            // Link both mock channels and open
            const other = pcs.find((p) => p !== pc);
            if (pc._channel && other?._channel) {
              pc._channel.remote = other._channel;
              other._channel.remote = pc._channel;
              other._channel.open();
              pc._channel.open();
            }
          }
        }
      },
      async addIceCandidate() {},
      close() {
        pc.connectionState = 'closed';
        pc.iceConnectionState = 'closed';
      }
    };
    pcs.push(pc);
    return pc;
  };

  return { makeFactory, createdConfigs, pcs };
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

describe('WebRTC Signaling + DataChannel P2P + Symmetric NAT (TURN)', () => {
  it('should include TURN server credentials in RTCConfiguration for Symmetric NAT', async () => {
    const turnServers: IIceServerConfig[] = [
      { urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'u', credential: 'p' }
    ];
    const { mockFetch } = createMockEdgeServer(turnServers);
    const signaling = new WebRtcSignalingClient(new ApiConfig(), mockFetch);
    await signaling.sendPresence('BBBB');

    const { makeFactory, createdConfigs } = createFakePcPair();
    const bob = new WebRtcP2pManager({ localNodeId: 'BBBB', signaling, peerConnectionFactory: makeFactory() });
    const alice = new WebRtcP2pManager({ localNodeId: 'AAAA', signaling, peerConnectionFactory: makeFactory() });

    const sendPromise = alice.sendToPeer('BBBB', new Uint8Array([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 20));
    await bob.pollAndHandleSignals();
    await new Promise((r) => setTimeout(r, 20));
    await alice.pollAndHandleSignals();

    const ok = await sendPromise;
    expect(ok).toBe(true);
    expect(alice.isTurnConfigured()).toBe(true);
    expect(createdConfigs[0].iceServers.some((s) => String(s.urls).startsWith('turn:'))).toBe(true);
  });

  it('should deliver directly via WebRTC DataChannel when both online (zero KV fallback)', async () => {
    const { mockFetch, kvBundles } = createMockEdgeServer();
    const apiConfig = new ApiConfig();
    const aliceSig = new WebRtcSignalingClient(apiConfig, mockFetch);
    const bobSig = new WebRtcSignalingClient(apiConfig, mockFetch);

    const { makeFactory } = createFakePcPair();
    const origProfile = new AuthManager().getProfile();
    const aliceProfile = makeProfile('Alice-P2P');
    const bobProfile = makeProfile('Bob-P2P');

    const aliceId = aliceProfile.nodeId.slice(0, 4).toUpperCase();
    const bobId = bobProfile.nodeId.slice(0, 4).toUpperCase();

    const aliceP2p = new WebRtcP2pManager({ localNodeId: aliceId, signaling: aliceSig, peerConnectionFactory: makeFactory() });
    const bobP2p = new WebRtcP2pManager({ localNodeId: bobId, signaling: bobSig, peerConnectionFactory: makeFactory() });

    try {
      await aliceSig.sendPresence(aliceId);
      await bobSig.sendPresence(bobId);

      // Setup Bob listener
      AuthManager.setCachedProfile(bobProfile);
      const bobChat = new ChatMessageManager();
      bobChat.registerPeerPublicKey(aliceProfile.shortId, aliceProfile.keyPair.publicKey);
      bobChat.setWebRtcP2pManager(bobP2p);

      // Alice queues E2EE message
      AuthManager.setCachedProfile(aliceProfile);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bobProfile.shortId, bobProfile.keyPair.publicKey);
      aliceChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));
      aliceChat.setWebRtcP2pManager(aliceP2p);

      const secret = 'ข้อความตรง P2P ไม่ผ่าน KV';
      expect(aliceChat.sendDirectMessage(bobProfile.shortId, secret)).toBe(true);

      // Run Alice sync while Bob polls signaling
      const syncPromise = aliceChat.syncCloudRelay(true);
      await new Promise((r) => setTimeout(r, 20));
      await bobP2p.pollAndHandleSignals();
      await new Promise((r) => setTimeout(r, 20));
      await aliceP2p.pollAndHandleSignals();

      const res = await syncPromise;
      expect(res.sentP2p).toBe(1);
      expect(res.uploaded).toBe(0);
      expect(kvBundles.size).toBe(0);

      // Verify Bob decrypted the P2P message
      AuthManager.setCachedProfile(bobProfile);
      let bobMsgs: any[] = [];
      bobChat.getDirectMessagesStore().subscribe((m) => { bobMsgs = m; })();
      expect(bobMsgs.some((m) => m.text === secret)).toBe(true);
    } finally {
      aliceP2p.closeAll();
      bobP2p.closeAll();
      AuthManager.setCachedProfile(origProfile);
    }
  });

  it('should fall back to Cloudflare KV Relay when peer is offline', async () => {
    const { mockFetch, kvBundles } = createMockEdgeServer();
    const apiConfig = new ApiConfig();
    const origProfile = new AuthManager().getProfile();
    const aliceProfile = makeProfile('Alice-Offline');
    const bobProfile = makeProfile('Bob-Offline');
    const aliceId = aliceProfile.nodeId.slice(0, 4).toUpperCase();

    const { makeFactory, createdConfigs } = createFakePcPair();
    const aliceP2p = new WebRtcP2pManager({
      localNodeId: aliceId,
      signaling: new WebRtcSignalingClient(apiConfig, mockFetch),
      peerConnectionFactory: makeFactory()
    });

    try {
      AuthManager.setCachedProfile(aliceProfile);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bobProfile.shortId, bobProfile.keyPair.publicKey);
      aliceChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));
      aliceChat.setWebRtcP2pManager(aliceP2p);

      // Bob NEVER sent presence -> offline
      expect(aliceChat.sendDirectMessage(bobProfile.shortId, 'ข้อความฝาก KV')).toBe(true);
      const res = await aliceChat.syncCloudRelay(true);

      expect(res.sentP2p).toBe(0);
      expect(res.uploaded).toBe(1);
      expect(kvBundles.size).toBe(1);
      expect(createdConfigs.length).toBe(0); // Never even tried WebRTC when offline
    } finally {
      aliceP2p.closeAll();
      AuthManager.setCachedProfile(origProfile);
    }
  });

  it('should fall back to KV Relay when ICE fails (Symmetric NAT without TURN)', async () => {
    const { mockFetch, kvBundles } = createMockEdgeServer();
    const apiConfig = new ApiConfig();
    const aliceSig = new WebRtcSignalingClient(apiConfig, mockFetch);
    const bobSig = new WebRtcSignalingClient(apiConfig, mockFetch);

    const { makeFactory } = createFakePcPair({ failIce: true });
    const origProfile = new AuthManager().getProfile();
    const aliceProfile = makeProfile('Alice-Nat');
    const bobProfile = makeProfile('Bob-Nat');
    const aliceId = aliceProfile.nodeId.slice(0, 4).toUpperCase();
    const bobId = bobProfile.nodeId.slice(0, 4).toUpperCase();

    const aliceP2p = new WebRtcP2pManager({
      localNodeId: aliceId,
      signaling: aliceSig,
      peerConnectionFactory: makeFactory(),
      connectTimeoutMs: 500
    });
    const bobP2p = new WebRtcP2pManager({
      localNodeId: bobId,
      signaling: bobSig,
      peerConnectionFactory: makeFactory(),
      connectTimeoutMs: 500
    });

    try {
      await bobSig.sendPresence(bobId);
      AuthManager.setCachedProfile(aliceProfile);
      const aliceChat = new ChatMessageManager();
      aliceChat.registerPeerPublicKey(bobProfile.shortId, bobProfile.keyPair.publicKey);
      aliceChat.setCloudRelayClient(new CloudRelayClient(apiConfig, mockFetch));
      aliceChat.setWebRtcP2pManager(aliceP2p);

      expect(aliceChat.sendDirectMessage(bobProfile.shortId, 'ผ่าน KV หลัง ICE fail')).toBe(true);
      const syncPromise = aliceChat.syncCloudRelay(true);
      await new Promise((r) => setTimeout(r, 20));
      await bobP2p.pollAndHandleSignals();
      await new Promise((r) => setTimeout(r, 20));
      await aliceP2p.pollAndHandleSignals();

      const res = await syncPromise;
      expect(res.sentP2p).toBe(0);
      expect(res.uploaded).toBe(1);
      expect(kvBundles.size).toBe(1);
    } finally {
      aliceP2p.closeAll();
      bobP2p.closeAll();
      AuthManager.setCachedProfile(origProfile);
    }
  });
});
