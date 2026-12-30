/**
 * WebRTC DataChannel P2P Manager
 * Connects directly peer-to-peer when both nodes are online (supporting TURN for Symmetric NAT).
 * Automatically returns false on offline peers or ICE failure so callers fall back to KV Relay.
 * Protocol: TOG v1.1 Online Direct P2P Transport
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */

import { WebRtcSignalingClient, type IIceServerConfig, type ISignalingMessage } from './WebRtcSignalingClient';

export interface IDataChannelLike {
  readyState: string;
  binaryType: string;
  send(data: Uint8Array | ArrayBuffer): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((err: any) => void) | null;
  onmessage: ((event: { data: any }) => void) | null;
}

export interface IPeerConnectionLike {
  connectionState: string;
  iceConnectionState: string;
  createDataChannel(label: string, options?: { ordered?: boolean }): IDataChannelLike;
  createOffer(): Promise<{ type: string; sdp?: string }>;
  createAnswer(): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(desc: any): Promise<void>;
  setRemoteDescription(desc: any): Promise<void>;
  addIceCandidate(candidate: any): Promise<void>;
  close(): void;
  onicecandidate: ((event: { candidate: any }) => void) | null;
  ondatachannel: ((event: { channel: IDataChannelLike }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
}

export type PeerConnectionFactory = (config: { iceServers: IIceServerConfig[] }) => IPeerConnectionLike;
export type IncomingDataCallback = (peerNodeId: string, payload: Uint8Array) => void;

interface IPeerSession {
  peerNodeId: string;
  pc: IPeerConnectionLike;
  channel: IDataChannelLike | null;
  makingOffer: boolean;
  isOpen: boolean;
  openWaiters: Array<(ok: boolean) => void>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 6000;
const DATA_CHANNEL_LABEL = 'tog-v11-mesh';

export class WebRtcP2pManager {
  private localNodeId: string;
  private signaling: WebRtcSignalingClient;
  private pcFactory: PeerConnectionFactory;
  private sessions = new Map<string, IPeerSession>();
  private subscribers = new Set<IncomingDataCallback>();
  private connectTimeoutMs: number;
  private lastIceConfig: IIceServerConfig[] = [];
  private turnActive = false;

  constructor(options: {
    localNodeId: string;
    signaling: WebRtcSignalingClient;
    peerConnectionFactory?: PeerConnectionFactory;
    connectTimeoutMs?: number;
  }) {
    this.localNodeId = WebRtcP2pManager.normalizeNodeId(options.localNodeId);
    this.signaling = options.signaling;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.pcFactory =
      options.peerConnectionFactory ??
      ((config) => {
        const RTCPC = (globalThis as any).RTCPeerConnection;
        if (typeof RTCPC !== 'function') {
          throw new Error('RTCPeerConnection unavailable in this runtime');
        }
        return new RTCPC(config) as IPeerConnectionLike;
      });
  }

  public static normalizeNodeId(nodeId: string): string {
    return nodeId.replace(/^#/, '').slice(0, 4).toUpperCase();
  }

  public setLocalNodeId(nodeId: string): void {
    this.localNodeId = WebRtcP2pManager.normalizeNodeId(nodeId);
  }

  public isTurnConfigured(): boolean {
    return this.turnActive;
  }

  public getLastIceServers(): IIceServerConfig[] {
    return [...this.lastIceConfig];
  }

  public isWebRtcSupported(): boolean {
    return typeof (globalThis as any).RTCPeerConnection === 'function';
  }

  public subscribe(callback: IncomingDataCallback): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  public isPeerConnected(peerNodeId: string): boolean {
    const id = WebRtcP2pManager.normalizeNodeId(peerNodeId);
    const session = this.sessions.get(id);
    return Boolean(session && session.isOpen && session.channel && session.channel.readyState === 'open');
  }

  public getConnectedPeers(): string[] {
    const result: string[] = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.isOpen && session.channel?.readyState === 'open') {
        result.push(id);
      }
    }
    return result;
  }

  /**
   * Sends raw TOG v1.1 wire bytes directly over WebRTC DataChannel.
   * Returns true if delivered directly P2P; returns false if peer is offline,
   * ICE/NAT traversal failed, or connection timed out (caller should fall back to KV Relay).
   */
  public async sendToPeer(peerNodeId: string, payload: Uint8Array): Promise<boolean> {
    const targetId = WebRtcP2pManager.normalizeNodeId(peerNodeId);
    if (!targetId || targetId === this.localNodeId || targetId === 'FFFF') {
      return false;
    }

    // 1. Reuse already-open DataChannel immediately
    const existing = this.sessions.get(targetId);
    if (existing && existing.isOpen && existing.channel?.readyState === 'open') {
      try {
        existing.channel.send(payload);
        return true;
      } catch {
        this.closePeer(targetId);
      }
    }

    // 2. Check online presence before attempting WebRTC negotiation
    const presence = await this.signaling.isPeerOnline(targetId);
    if (!presence.online) {
      return false;
    }

    // 3. Initiate offer and wait for DataChannel to open (or fail/timeout)
    try {
      const session = await this.getOrCreateSession(targetId, true);
      const opened = await this.waitForOpen(session);
      if (opened && session.channel && session.channel.readyState === 'open') {
        session.channel.send(payload);
        return true;
      }
      this.closePeer(targetId);
      return false;
    } catch {
      this.closePeer(targetId);
      return false;
    }
  }

  /**
   * Polls pending signaling messages and processes incoming offers, answers, and ICE candidates.
   */
  public async pollAndHandleSignals(): Promise<number> {
    const signals = await this.signaling.pollSignals(this.localNodeId);
    let processed = 0;
    for (const msg of signals) {
      try {
        await this.handleSignal(msg);
        processed++;
      } catch {}
    }
    return processed;
  }

  public async handleSignal(msg: ISignalingMessage): Promise<void> {
    const peerId = WebRtcP2pManager.normalizeNodeId(msg.fromNodeId);
    if (!peerId || peerId === this.localNodeId) return;

    if (msg.type === 'offer') {
      const session = await this.getOrCreateSession(peerId, false);
      const isPolite = this.localNodeId < peerId;
      // Glare resolution: impolite peer ignores colliding offer while making its own
      if (session.makingOffer && !isPolite) {
        return;
      }
      const offer = JSON.parse(msg.payload);
      await session.pc.setRemoteDescription(offer);
      const answer = await session.pc.createAnswer();
      await session.pc.setLocalDescription(answer);
      await this.signaling.sendSignal({
        fromNodeId: this.localNodeId,
        toNodeId: peerId,
        h3TileId: msg.h3TileId || '0',
        type: 'answer',
        payload: JSON.stringify(answer),
        timestamp: Date.now()
      });
      return;
    }

    if (msg.type === 'answer') {
      const session = this.sessions.get(peerId);
      if (!session) return;
      const answer = JSON.parse(msg.payload);
      await session.pc.setRemoteDescription(answer);
      return;
    }

    if (msg.type === 'candidate') {
      const session = this.sessions.get(peerId);
      if (!session) return;
      const candidate = JSON.parse(msg.payload);
      await session.pc.addIceCandidate(candidate);
    }
  }

  public closePeer(peerNodeId: string): void {
    const id = WebRtcP2pManager.normalizeNodeId(peerNodeId);
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.resolveWaiters(session, false);
    try {
      session.channel?.close();
    } catch {}
    try {
      session.pc.close();
    } catch {}
  }

  public closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closePeer(id);
    }
  }

  private async getOrCreateSession(peerId: string, asInitiator: boolean): Promise<IPeerSession> {
    const existing = this.sessions.get(peerId);
    if (existing) return existing;

    const iceResponse = await this.signaling.fetchIceServers();
    this.lastIceConfig = iceResponse.iceServers;
    this.turnActive = iceResponse.turnConfigured;

    const pc = this.pcFactory({ iceServers: iceResponse.iceServers });
    const session: IPeerSession = {
      peerNodeId: peerId,
      pc,
      channel: null,
      makingOffer: false,
      isOpen: false,
      openWaiters: []
    };

    pc.onicecandidate = (event) => {
      if (event?.candidate) {
        this.signaling
          .sendSignal({
            fromNodeId: this.localNodeId,
            toNodeId: peerId,
            h3TileId: '0',
            type: 'candidate',
            payload: JSON.stringify(event.candidate),
            timestamp: Date.now()
          })
          .catch(() => {});
      }
    };

    pc.ondatachannel = (event) => {
      if (event?.channel) {
        this.attachChannel(session, event.channel);
      }
    };

    const handleStateChange = () => {
      const state = pc.connectionState || pc.iceConnectionState;
      if (state === 'failed' || state === 'closed') {
        this.resolveWaiters(session, false);
        this.closePeer(peerId);
      }
    };
    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;

    this.sessions.set(peerId, session);

    if (asInitiator) {
      const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      this.attachChannel(session, channel);
      session.makingOffer = true;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this.signaling.sendSignal({
          fromNodeId: this.localNodeId,
          toNodeId: peerId,
          h3TileId: '0',
          type: 'offer',
          payload: JSON.stringify(offer),
          timestamp: Date.now()
        });
      } finally {
        session.makingOffer = false;
      }
    }

    return session;
  }

  private attachChannel(session: IPeerSession, channel: IDataChannelLike): void {
    session.channel = channel;
    try {
      channel.binaryType = 'arraybuffer';
    } catch {}

    channel.onopen = () => {
      session.isOpen = true;
      this.resolveWaiters(session, true);
    };

    channel.onclose = () => {
      session.isOpen = false;
      this.resolveWaiters(session, false);
    };

    channel.onerror = () => {
      session.isOpen = false;
      this.resolveWaiters(session, false);
    };

    channel.onmessage = (event) => {
      const raw = event?.data;
      let bytes: Uint8Array | null = null;
      if (raw instanceof Uint8Array) {
        bytes = raw;
      } else if (raw instanceof ArrayBuffer) {
        bytes = new Uint8Array(raw);
      } else if (ArrayBuffer.isView(raw)) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      }
      if (!bytes) return;
      for (const cb of this.subscribers) {
        try {
          cb(session.peerNodeId, bytes);
        } catch {}
      }
    };

    if (channel.readyState === 'open') {
      session.isOpen = true;
      this.resolveWaiters(session, true);
    }
  }

  private waitForOpen(session: IPeerSession): Promise<boolean> {
    if (session.isOpen && session.channel?.readyState === 'open') {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = session.openWaiters.indexOf(done);
        if (idx >= 0) session.openWaiters.splice(idx, 1);
        resolve(false);
      }, this.connectTimeoutMs);

      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };

      session.openWaiters.push(done);
    });
  }

  private resolveWaiters(session: IPeerSession, ok: boolean): void {
    const waiters = session.openWaiters.splice(0, session.openWaiters.length);
    for (const waiter of waiters) {
      waiter(ok);
    }
  }
}
