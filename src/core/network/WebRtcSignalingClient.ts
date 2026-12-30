/**
 * WebRTC Signaling & ICE/TURN Client
 * Handles online presence heartbeats, SDP/ICE mailbox exchange, and ICE/TURN config
 * Protocol: TOG v1.1 Online Direct P2P Signaling
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */

import { ApiConfig } from './ApiConfig';

export interface ISignalingMessage {
  signalId?: string;
  fromNodeId: string;
  toNodeId: string;
  h3TileId: string;
  type: 'offer' | 'answer' | 'candidate';
  payload: string;
  timestamp: number;
}

export interface IIceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IIceServersResponse {
  iceServers: IIceServerConfig[];
  turnConfigured: boolean;
}

export interface IPresenceStatus {
  nodeId: string;
  online: boolean;
  h3TileId?: string;
  lastSeen?: number;
}

export const DEFAULT_STUN_ICE_SERVERS: IIceServerConfig[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
];

export class WebRtcSignalingClient {
  private apiConfig: ApiConfig;
  private fetchImpl: typeof fetch;
  private cachedIceServers: IIceServersResponse | null = null;
  private iceCacheExpiry = 0;

  constructor(apiConfig?: ApiConfig, customFetch?: typeof fetch) {
    this.apiConfig = apiConfig ?? new ApiConfig();
    this.fetchImpl = customFetch ?? ((input, init) => fetch(input, init));
  }

  private normalizeNodeId(nodeId: string): string {
    return nodeId.replace(/^#/, '').slice(0, 4).toUpperCase();
  }

  /**
   * Fetches ICE servers (STUN + optional TURN for Symmetric NAT traversal)
   * Caches result for 10 minutes to minimize Worker requests.
   */
  public async fetchIceServers(forceRefresh = false): Promise<IIceServersResponse> {
    if (!forceRefresh && this.cachedIceServers && Date.now() < this.iceCacheExpiry) {
      return this.cachedIceServers;
    }

    const url = this.apiConfig.resolveSignalingUrl('/signal/ice-servers');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) {
        return { iceServers: DEFAULT_STUN_ICE_SERVERS, turnConfigured: false };
      }
      const data = (await res.json()) as Partial<IIceServersResponse>;
      const servers = Array.isArray(data?.iceServers) && data.iceServers.length > 0
        ? data.iceServers
        : DEFAULT_STUN_ICE_SERVERS;
      const result: IIceServersResponse = {
        iceServers: servers,
        turnConfigured: Boolean(data?.turnConfigured)
      };
      this.cachedIceServers = result;
      this.iceCacheExpiry = Date.now() + 10 * 60 * 1000;
      return result;
    } catch {
      return { iceServers: DEFAULT_STUN_ICE_SERVERS, turnConfigured: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Announces that this node is currently online for direct WebRTC P2P connections.
   */
  public async sendPresence(nodeId: string, h3TileId = '0'): Promise<boolean> {
    const cleanId = this.normalizeNodeId(nodeId);
    const url = this.apiConfig.resolveSignalingUrl('/signal/presence');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: cleanId, h3TileId }),
        signal: controller.signal
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Checks whether a remote peer currently has an active online presence heartbeat.
   */
  public async isPeerOnline(nodeId: string): Promise<IPresenceStatus> {
    const cleanId = this.normalizeNodeId(nodeId);
    const url = this.apiConfig.resolveSignalingUrl(`/signal/presence?nodeId=${encodeURIComponent(cleanId)}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) return { nodeId: cleanId, online: false };
      const data = (await res.json()) as Partial<IPresenceStatus>;
      return {
        nodeId: cleanId,
        online: Boolean(data?.online),
        h3TileId: data?.h3TileId,
        lastSeen: data?.lastSeen
      };
    } catch {
      return { nodeId: cleanId, online: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends an SDP offer/answer or ICE candidate to a peer's signaling mailbox.
   */
  public async sendSignal(msg: ISignalingMessage): Promise<boolean> {
    const url = this.apiConfig.resolveSignalingUrl('/signal/send');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const payload: ISignalingMessage = {
        ...msg,
        fromNodeId: this.normalizeNodeId(msg.fromNodeId),
        toNodeId: this.normalizeNodeId(msg.toNodeId),
        timestamp: msg.timestamp || Date.now()
      };
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Drains pending signaling messages addressed to this node.
   */
  public async pollSignals(nodeId: string): Promise<ISignalingMessage[]> {
    const cleanId = this.normalizeNodeId(nodeId);
    const url = this.apiConfig.resolveSignalingUrl(`/signal/poll?nodeId=${encodeURIComponent(cleanId)}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { signals?: ISignalingMessage[] };
      return Array.isArray(data?.signals) ? data.signals : [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}
