/**
 * Zero-Knowledge Hybrid Cloud Relay Client
 * Bridges offline BLE Mesh nodes across districts/provinces when any node has Internet connectivity
 * Protocol: TOG v1.1 Hybrid Gateway Relay
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */

import { ApiConfig } from './ApiConfig';

export interface ICloudRelayEnvelope {
  bundleId: string;
  recipientShortId: string; // e.g. "5D72" or "FFFF" for broadcast
  targetH3Index: string;    // hex string or "0"
  payloadBase64: string;    // Raw TOG wire bytes (E2EE ciphertext for direct chats)
  ttlSeconds: number;       // 7 days chat / 14 days SOS
  isSos: boolean;
  createdAt: number;
}

export class CloudRelayClient {
  private apiConfig: ApiConfig;
  private fetchImpl: typeof fetch;
  private uploadedIds = new Map<string, string>(); // bundleId -> deleteToken
  private maxTrackedIds = 500;

  constructor(apiConfig?: ApiConfig, customFetch?: typeof fetch) {
    this.apiConfig = apiConfig ?? new ApiConfig();
    this.fetchImpl = customFetch ?? ((input, init) => fetch(input, init));
  }

  public static encodeBytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return typeof btoa !== 'undefined'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  }

  public static decodeBase64ToBytes(base64: string): Uint8Array {
    const binaryString = typeof atob !== 'undefined'
      ? atob(base64)
      : Buffer.from(base64, 'base64').toString('binary');
    const out = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      out[i] = binaryString.charCodeAt(i);
    }
    return out;
  }

  public async uploadBundle(envelope: ICloudRelayEnvelope): Promise<boolean> {
    if (this.uploadedIds.has(envelope.bundleId)) {
      return true; // Deduplicated
    }

    const url = this.apiConfig.resolveSignalingUrl('/relay/bundles');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope),
        signal: controller.signal
      });
      if (!res.ok) return false;

      let deleteToken = '';
      try {
        const data = await res.json();
        if (typeof data?.deleteToken === 'string') {
          deleteToken = data.deleteToken;
        }
      } catch {}

      if (this.uploadedIds.size >= this.maxTrackedIds) {
        const first = this.uploadedIds.keys().next().value;
        if (first) this.uploadedIds.delete(first);
      }
      this.uploadedIds.set(envelope.bundleId, deleteToken);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async fetchPendingBundles(recipientShortId: string): Promise<ICloudRelayEnvelope[]> {
    const cleanId = recipientShortId.replace(/^#/, '').slice(0, 4).toUpperCase();
    const url = this.apiConfig.resolveSignalingUrl(`/relay/bundles?recipient=${encodeURIComponent(cleanId)}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) return [];
      const data = await res.json();
      if (Array.isArray(data?.bundles)) {
        return data.bundles as ICloudRelayEnvelope[];
      }
      return [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  public async acknowledgeBundle(bundleId: string, recipientShortId?: string, deleteToken?: string): Promise<boolean> {
    const cleanRecip = (recipientShortId || '').replace(/^#/, '').slice(0, 4).toUpperCase();
    const token = deleteToken || this.uploadedIds.get(bundleId) || '';
    const query = cleanRecip ? `?recipient=${encodeURIComponent(cleanRecip)}` : '';
    const url = this.apiConfig.resolveSignalingUrl(`/relay/bundles/${encodeURIComponent(bundleId)}${query}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.apiConfig.getConfig().timeoutMs);

    try {
      const headers: Record<string, string> = {};
      if (token) headers['X-Delete-Token'] = token;
      const res = await this.fetchImpl(url, {
        method: 'DELETE',
        headers,
        signal: controller.signal
      });
      if (res.ok) {
        this.uploadedIds.delete(bundleId);
      }
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
