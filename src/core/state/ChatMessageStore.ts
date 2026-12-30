/**
 * Global Chat Message Manager & Persistent Store
 * Ensures zero-loss background radio chat packet ingestion, cross-tab sync, and unread tracking
 * Protocol: TOG v1.1 Chat Delivery Pipeline
 * Creator & Lead Architect: Thabot <thabo47@gmail.com>
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */

import { writable, derived, get } from 'svelte/store';
import { NativeBridgeDispatcher } from '../native/NativeBridgeDispatcher';
import { PacketSerializer, type ICompactDirectChat } from '../protocol/PacketSerializer';
import { TOG_MAGIC, TOGPacketType, TOGPriority, type ITOGPacket } from '../protocol/TOGPacket';
import { AuthManager } from '../auth/AuthManager';
import { CryptoEngine } from '../crypto/CryptoEngine';
import { BundleStore } from '../dtn/BundleStore';
import { HopGovernance } from '../dtn/HopGovernance';
import { Fragmenter, Reassembler, MAX_FRAGMENT_CHUNK_SIZE } from '../protocol/Fragmenter';
import { CloudRelayClient } from '../network/CloudRelayClient';
import type { WebRtcP2pManager } from '../network/WebRtcP2pManager';
import { peerDiscoveryManager } from './PeerDiscoveryStore';

export interface IIncomingMessageAlert {
  id: string;
  sender: string;
  senderId: string;
  text: string;
  time: string;
  isBroadcast: boolean;
}

export const incomingMessageAlertStore = writable<IIncomingMessageAlert | null>(null);

export interface IChatMessage {
  id: string;
  sender: string;
  isSelf: boolean;
  text: string;
  time: string;
  hops: string;
  hasPhoto?: boolean;
  recipientId?: string;
  timestamp: number;
  isUnread?: boolean;
}

export interface IBroadcastChatMessage {
  id: string;
  sender: string;
  text: string;
  time: string;
  hops: string;
  isPinned?: boolean;
  timestamp: number;
}

export class ChatMessageManager {
  private directMessagesStore = writable<IChatMessage[]>([]);
  private broadcastMessagesStore = writable<IBroadcastChatMessage[]>([]);
  private activeRecipientStore = writable<string | null>(null);
  private unreadCountStore = writable<number>(0);

  private dispatcher = NativeBridgeDispatcher.getInstance();
  private auth = new AuthManager();
  private unsubscribeRadio: (() => void) | null = null;
  private seenPacketMap = new Map<string, number>();
  private bundleStore = new BundleStore();
  private reassembler = new Reassembler();
  private cloudRelayClient: CloudRelayClient | null = null;
  private webRtcP2pManager: WebRtcP2pManager | null = null;
  private unsubscribeP2p: (() => void) | null = null;
  private relayJitterEnabled = true;

  public setCloudRelayClient(client: CloudRelayClient | null): void {
    this.cloudRelayClient = client;
  }

  public setWebRtcP2pManager(manager: WebRtcP2pManager | null): void {
    if (this.unsubscribeP2p) {
      this.unsubscribeP2p();
      this.unsubscribeP2p = null;
    }
    this.webRtcP2pManager = manager;
    if (manager) {
      this.unsubscribeP2p = manager.subscribe((_peerNodeId, payload) => {
        this.handleIncomingRadioPacket(payload, -30);
      });
    }
  }

  /**
   * Synchronizes pending DTN bundles using Online WebRTC P2P first when both peers are online.
   * Falls back to the Zero-Knowledge Cloud Relay (KV) only when the peer is offline or P2P fails.
   */
  public async syncCloudRelay(isOnline: boolean): Promise<{ uploaded: number; downloaded: number; sentP2p: number }> {
    if (!isOnline || (!this.cloudRelayClient && !this.webRtcP2pManager)) {
      return { uploaded: 0, downloaded: 0, sentP2p: 0 };
    }

    const profile = this.auth.getProfile();
    const myPubHex = profile.nodeId.slice(0, 4).toUpperCase();
    let uploaded = 0;
    let downloaded = 0;
    let sentP2p = 0;

    // 1. Uplink: prefer direct WebRTC P2P when recipient is online; otherwise push E2EE/SOS to KV Relay
    this.bundleStore.pruneExpired();
    const pending = this.bundleStore.getMissingBundlesForPeer(new Set());
    for (const bundle of pending) {
      let recipientShortId = 'FFFF';
      let isSos = bundle.priority === 0x0f;
      let isEncrypted = false;
      try {
        const parsed = PacketSerializer.deserialize(bundle.bundleData);
        if (parsed.recipientHash && parsed.recipientHash.length >= 2) {
          recipientShortId = Array.from(parsed.recipientHash.subarray(0, 2))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('')
            .toUpperCase();
        }
        isSos = parsed.header.packetType === TOGPacketType.SOS_BEACON;
        isEncrypted = (parsed.header.flags & ChatMessageManager.E2EE_FLAG_BIT) !== 0;
      } catch {}

      if (!isEncrypted && !isSos) {
        continue; // Security policy: never send unencrypted direct chat over cloud/signaling
      }

      // 1a. Try direct P2P DataChannel first (zero KV write when both peers are online)
      if (this.webRtcP2pManager && recipientShortId !== 'FFFF') {
        const deliveredP2p = await this.webRtcP2pManager.sendToPeer(recipientShortId, bundle.bundleData);
        if (deliveredP2p) {
          sentP2p++;
          this.bundleStore.deleteBundle(bundle.id);
          continue;
        }
      }

      // 1b. Offline or ICE/NAT failure -> fallback to Cloudflare Worker KV Relay
      if (!this.cloudRelayClient) continue;
      const ttlSeconds = Math.max(60, Math.round((bundle.expiresAt - Date.now()) / 1000));
      const ok = await this.cloudRelayClient.uploadBundle({
        bundleId: bundle.id,
        recipientShortId,
        targetH3Index: bundle.destinationH3.toString(16),
        payloadBase64: CloudRelayClient.encodeBytesToBase64(bundle.bundleData),
        ttlSeconds,
        isSos,
        createdAt: bundle.createdAt
      });
      if (ok) uploaded++;
    }

    // 2. Downlink: fetch offline-buffered bundles addressed to this node from KV Relay
    if (this.cloudRelayClient) {
      const incoming = await this.cloudRelayClient.fetchPendingBundles(myPubHex);
      for (const env of incoming) {
        try {
          const wireBytes = CloudRelayClient.decodeBase64ToBytes(env.payloadBase64);
          this.handleIncomingRadioPacket(wireBytes, -40);
          await this.cloudRelayClient.acknowledgeBundle(env.bundleId, myPubHex);
          downloaded++;
        } catch {}
      }
    }

    return { uploaded, downloaded, sentP2p };
  }
  private peerPublicKeys = new Map<string, Uint8Array>();

  private static readonly DIRECT_STORAGE_KEY = 'outgrid_chat_direct_v2';
  private static readonly BROADCAST_STORAGE_KEY = 'outgrid_chat_broadcast_v2';
  private static readonly PEER_PUBKEYS_STORAGE_KEY = 'outgrid_peer_pubkeys_v1';
  private static readonly DTN_BUNDLES_KEY = 'outgrid_dtn_bundles_v1';
  private static readonly DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5-minute replay suppression window
  private static readonly MAX_PERSISTED_BUNDLES = 200;
  public static readonly E2EE_FLAG_BIT = 0x01;

  public registerPeerPublicKey(shortNodeId: string, publicKey: Uint8Array): void {
    const key = shortNodeId.replace(/^#/, '').slice(0, 4).toUpperCase();
    this.peerPublicKeys.set(key, publicKey);
    this.savePeerPublicKeys();
  }

  public getPeerPublicKey(shortNodeId: string): Uint8Array | undefined {
    const key = shortNodeId.replace(/^#/, '').slice(0, 4).toUpperCase();
    return this.peerPublicKeys.get(key);
  }

  private savePeerPublicKeys(): void {
    try {
      const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? g['localStorage'] : null;
      if (!storage) return;
      const serialized: Record<string, string> = {};
      for (const [k, bytes] of this.peerPublicKeys.entries()) {
        serialized[k] = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
      storage.setItem(ChatMessageManager.PEER_PUBKEYS_STORAGE_KEY, JSON.stringify(serialized));
    } catch {}
  }

  private loadPeerPublicKeys(): void {
    try {
      const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? g['localStorage'] : null;
      if (!storage) return;
      const raw = storage.getItem(ChatMessageManager.PEER_PUBKEYS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, hex] of Object.entries(parsed)) {
          if (typeof hex === 'string' && hex.length === 64) {
            const bytes = new Uint8Array(32);
            for (let i = 0; i < 32; i++) {
              bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
            }
            this.peerPublicKeys.set(k, bytes);
          }
        }
      }
    } catch {}
  }

  /**
   * Slices a large payload (long Thai text, compressed WebP image, or Opus voice memo)
   * into MTU-safe fragments via Fragmenter and transmits each wire frame.
   */
  public sendFragmentedPayload(
    messageId: bigint,
    payload: Uint8Array,
    chunkSize: number = MAX_FRAGMENT_CHUNK_SIZE
  ): Uint8Array[] {
    const fragments = Fragmenter.slice(messageId, payload, chunkSize);
    const wireFrames: Uint8Array[] = [];
    for (const frag of fragments) {
      const frame = Fragmenter.serializeFragment(frag);
      wireFrames.push(frame);
      try {
        this.dispatcher.transmitRadioPacket(frame, true);
      } catch {}
    }
    return wireFrames;
  }

  /**
   * Reassembles an incoming serialized fragment (supports out-of-order arrival).
   * Returns complete payload once all chunks arrive, or null while waiting for remaining chunks.
   */
  public handleIncomingFragment(frame: Uint8Array): Uint8Array | null {
    try {
      const frag = Fragmenter.deserializeFragment(frame);
      return this.reassembler.ingestFragment(frag);
    } catch {
      return null;
    }
  }

  public setRelayJitterEnabled(enabled: boolean): void {
    this.relayJitterEnabled = enabled;
  }

  public getBundleStore(): BundleStore {
    return this.bundleStore;
  }

  public markBundleDelivered(messageId: string): boolean {
    const bundle = this.bundleStore.getBundle(messageId);
    if (!bundle) return false;
    this.bundleStore.deleteBundle(messageId);
    return true;
  }

  public flushPendingBundles(isCarriedByMule: boolean = false): number {
    this.bundleStore.pruneExpired();
    const pending = this.bundleStore.getMissingBundlesForPeer(new Set());
    let sent = 0;
    for (const bundle of pending) {
      HopGovernance.processHop(bundle, isCarriedByMule);
      try {
        this.dispatcher.transmitRadioPacket(bundle.bundleData, true);
        sent++;
      } catch {}
    }
    return sent;
  }

  private relayPacketIfEligible(packet: ITOGPacket, senderHex: string, myPubHex: string): boolean {
    if (!packet.header || packet.header.ttlHops <= 1) return false;
    if (senderHex === myPubHex) return false;

    const relayKey = `relay:${senderHex}:${packet.messageId.toString()}`;
    if (this.isDuplicatePacket(relayKey, Date.now())) {
      return false;
    }

    const relayedPacket: ITOGPacket = {
      ...packet,
      header: {
        ...packet.header,
        ttlHops: packet.header.ttlHops - 1
      }
    };

    try {
      const relayedBytes = PacketSerializer.serialize(relayedPacket);
      if (this.relayJitterEnabled && typeof setTimeout !== 'undefined') {
        const delayMs = 150 + Math.floor(Math.random() * 450);
        setTimeout(() => {
          try {
            this.dispatcher.transmitRadioPacket(relayedBytes, true);
          } catch {}
        }, delayMs);
      } else {
        this.dispatcher.transmitRadioPacket(relayedBytes, true);
      }
      return true;
    } catch {
      return false;
    }
  }

  constructor() {
    this.loadPersistedMessages();
    this.loadPeerPublicKeys();
    this.initRadioPacketListener();
  }

  public isDuplicatePacket(key: string, now: number = Date.now()): boolean {
    const lastSeen = this.seenPacketMap.get(key);
    if (lastSeen !== undefined && (now - lastSeen) < ChatMessageManager.DEDUP_WINDOW_MS) {
      return true;
    }
    this.seenPacketMap.set(key, now);
    if (this.seenPacketMap.size > 1000) {
      for (const [k, timestamp] of this.seenPacketMap.entries()) {
        if (now - timestamp > 60000) {
          this.seenPacketMap.delete(k);
        }
      }
    }
    return false;
  }

  public getDirectMessagesStore() {
    return this.directMessagesStore;
  }

  public getBroadcastMessagesStore() {
    return this.broadcastMessagesStore;
  }

  public getActiveRecipientStore() {
    return this.activeRecipientStore;
  }

  public getUnreadCountStore() {
    return this.unreadCountStore;
  }

  public setActiveRecipient(recipientId: string | null) {
    this.activeRecipientStore.set(recipientId);
    if (recipientId) {
      this.markConversationAsRead(recipientId);
    }
  }

  public markConversationAsRead(recipientId: string) {
    this.directMessagesStore.update(messages => {
      let updated = false;
      const normalizedRecipient = recipientId.toUpperCase();
      const newMessages = messages.map(msg => {
        const msgRecipient = (msg.recipientId || '').toUpperCase();
        if (msg.isUnread && (msgRecipient.includes(normalizedRecipient) || normalizedRecipient.includes(msgRecipient))) {
          updated = true;
          return { ...msg, isUnread: false };
        }
        return msg;
      });
      if (updated) {
        this.recalculateUnreadCount(newMessages);
        this.savePersistedMessages(newMessages, get(this.broadcastMessagesStore));
      }
      return newMessages;
    });
  }

  private recalculateUnreadCount(messages: IChatMessage[]) {
    const unreadTotal = messages.filter(m => !m.isSelf && m.isUnread).length;
    this.unreadCountStore.set(unreadTotal);
  }

  private loadPersistedMessages() {
    try {
      const g = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? (g as any)['localStorage'] : null;
      if (storage) {
        const directRaw = storage.getItem(ChatMessageManager.DIRECT_STORAGE_KEY);
        if (directRaw) {
          const parsed = JSON.parse(directRaw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            this.directMessagesStore.set(parsed);
            this.recalculateUnreadCount(parsed);
          } else {
            this.seedInitialMessages();
          }
        } else {
          this.seedInitialMessages();
        }

        const bcastRaw = storage.getItem(ChatMessageManager.BROADCAST_STORAGE_KEY);
        if (bcastRaw) {
          const parsedBcast = JSON.parse(bcastRaw);
          if (Array.isArray(parsedBcast) && parsedBcast.length > 0) {
            this.broadcastMessagesStore.set(parsedBcast);
          } else {
            this.seedInitialBroadcasts();
          }
        } else {
          this.seedInitialBroadcasts();
        }
      } else {
        this.seedInitialMessages();
        this.seedInitialBroadcasts();
      }
    } catch {
      this.seedInitialMessages();
      this.seedInitialBroadcasts();
    }
  }

  private seedInitialMessages() {
    this.directMessagesStore.set([]);
    this.recalculateUnreadCount([]);
  }

  private seedInitialBroadcasts() {
    this.broadcastMessagesStore.set([]);
  }

  public triggerMessageAlert(alert: IIncomingMessageAlert) {
    incomingMessageAlertStore.set(alert);

    // 1. Synthesize audio chime (Web Audio API - 100% offline, zero assets required)
    try {
      const AudioCtxClass = (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext;
      if (AudioCtxClass) {
        const ctx = new AudioCtxClass();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15); // A5
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.45);
      }
    } catch {}

    // 2. Hardware Vibration
    try {
      const g: any = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
      if (g?.navigator?.vibrate) {
        g.navigator.vibrate([150, 80, 150]);
      }
    } catch {}

    // 3. Native Android Notification banner & screen wake
    try {
      const g: any = typeof window !== 'undefined' ? window : null;
      if (g?.AndroidBridge) {
        if (typeof g.AndroidBridge.showMessageNotification === 'function') {
          g.AndroidBridge.showMessageNotification(alert.sender, alert.text);
        }
        if (typeof g.AndroidBridge.wakeScreenForEmergency === 'function') {
          g.AndroidBridge.wakeScreenForEmergency();
        }
      }
    } catch {}
  }

  private savePersistedMessages(direct: IChatMessage[], bcast: IBroadcastChatMessage[]) {
    try {
      const g = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? (g as any)['localStorage'] : null;
      if (storage) {
        storage.setItem(ChatMessageManager.DIRECT_STORAGE_KEY, JSON.stringify(direct.slice(-200)));
        storage.setItem(ChatMessageManager.BROADCAST_STORAGE_KEY, JSON.stringify(bcast.slice(-100)));
      }
    } catch {}
  }

  private initRadioPacketListener() {
    this.unsubscribeRadio = this.dispatcher.subscribeToPackets(event => {
      this.handleIncomingRadioPacket(event.bytes, event.rssi);
    });
  }

  public handleIncomingRadioPacket(bytes: Uint8Array, rssi: number) {
    if (bytes.length < 14) return;
    if (bytes[0] !== 0x54 || bytes[1] !== 0x4f) return; // TOG Magic (0x544F)

    const pType = bytes[2] & 0x1f;
    if (pType !== TOGPacketType.DIRECT_CHAT && pType !== TOGPacketType.GROUP_CHAT) return;

    const profile = this.auth.getProfile();
    let myNumericShortId = 0x47a1;
    try {
      const parsed = parseInt(profile.nodeId.slice(0, 4), 16);
      if (!isNaN(parsed) && parsed > 0) myNumericShortId = parsed;
    } catch {}

    const myPubHex = profile.nodeId.slice(0, 4).toUpperCase();
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const now = Date.now();
    const activeRecip = get(this.activeRecipientStore);

    // 1. Compact Direct Chat (<= 28 bytes)
    if (bytes.length <= 28) {
      try {
        const compact = PacketSerializer.deserializeCompactDirectChat(bytes);
        if (compact.senderShortId === myNumericShortId) return; // Echo suppression

        const isBroadcast = compact.recipientShortId === 0xffff;
        const isForMe = compact.recipientShortId === myNumericShortId || isBroadcast;
        if (!isForMe) return;

        const senderHex = `#${compact.senderShortId.toString(16).padStart(4, '0').toUpperCase()}`;
        const dedupKey = `compact:${compact.senderShortId}:${compact.truncatedMsgId || compact.textPayload}:${compact.textPayload}`;
        if (this.isDuplicatePacket(dedupKey, now)) {
          return; // Suppress duplicate burst advertisement packets
        }

        const msgId = compact.truncatedMsgId ? `d-${compact.truncatedMsgId}` : `d-${now}`;
        const bcastId = compact.truncatedMsgId ? `b-${compact.truncatedMsgId}` : `b-${now}`;

        if (isBroadcast) {
          this.broadcastMessagesStore.update(msgs => {
            if (msgs.some(m => m.id === bcastId || (m.sender.includes(senderHex) && m.text === compact.textPayload && Math.abs(m.timestamp - now) < 5000))) {
              return msgs;
            }
            const next = [
              ...msgs,
              {
                id: bcastId,
                sender: `โหนด ${senderHex}`,
                text: compact.textPayload,
                time: timeStr,
                hops: '1 Hop',
                timestamp: now
              }
            ];
            this.savePersistedMessages(get(this.directMessagesStore), next);
            return next;
          });
          this.triggerMessageAlert({
            id: bcastId,
            sender: `📢 ประกาศ (${senderHex})`,
            senderId: senderHex,
            text: compact.textPayload,
            time: timeStr,
            isBroadcast: true
          });
        } else {
          peerDiscoveryManager.addFriendPeer(senderHex);
          const isCurrentlyChatting = activeRecip && activeRecip.toUpperCase().includes(senderHex.toUpperCase());
          const newMsg: IChatMessage = {
            id: msgId,
            sender: `โหนด ${senderHex}`,
            isSelf: false,
            text: compact.textPayload,
            time: timeStr,
            hops: '1 Hop',
            recipientId: senderHex,
            timestamp: now,
            isUnread: !isCurrentlyChatting
          };

          this.directMessagesStore.update(msgs => {
            if (msgs.some(m => m.id === newMsg.id || (m.sender.includes(senderHex) && (m.text === newMsg.text || m.text.startsWith(newMsg.text)) && Math.abs(m.timestamp - now) < 5000))) {
              return msgs;
            }
            const next = [...msgs, newMsg];
            this.recalculateUnreadCount(next);
            this.savePersistedMessages(next, get(this.broadcastMessagesStore));
            return next;
          });
          this.triggerMessageAlert({
            id: msgId,
            sender: `โหนด ${senderHex}`,
            senderId: senderHex,
            text: compact.textPayload,
            time: timeStr,
            isBroadcast: false
          });
        }
      } catch (err) {
        // Silently skip corrupted frame
      }
      return;
    }

    // 2. Standard TOG Packet (>= 39 bytes)
    if (bytes.length >= 39) {
      try {
        const packet = PacketSerializer.deserialize(bytes);
        let senderHex = Array.from(packet.senderPubkeyHash)
          .map(b => b.toString(16).padStart(2, '0'))
          .join('')
          .slice(0, 4)
          .toUpperCase();
        if (!senderHex) senderHex = 'NODE';
        if (senderHex === myPubHex) return; // Echo suppression

        const senderNodeId = `#${senderHex}`;
        const isBroadcast =
          packet.recipientHash.every(b => b === 0xff || b === 0x00) ||
          pType === TOGPacketType.GROUP_CHAT;

        const recipientHex = Array.from(packet.recipientHash.subarray(0, 2))
          .map(b => b.toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase();
        const isForMe = isBroadcast || recipientHex === myPubHex || recipientHex === 'FFFF';
        if (!isForMe) {
          // Multi-Hop Relay: forward packets addressed to other nodes if TTL > 1
          this.relayPacketIfEligible(packet, senderHex, myPubHex);
          return;
        }

        const isEncrypted = (packet.header.flags & ChatMessageManager.E2EE_FLAG_BIT) !== 0;
        let text: string;
        if (isEncrypted) {
          const senderPubKey = this.getPeerPublicKey(senderHex);
          if (senderPubKey) {
            try {
              const sessionKey = CryptoEngine.deriveSessionKey(profile.keyPair.privateKey, senderPubKey);
              const decrypted = CryptoEngine.decrypt(packet.payload, sessionKey);
              text = new TextDecoder('utf-8').decode(decrypted);
            } catch {
              text = '🔒 [ไม่สามารถถอดรหัสข้อความได้]';
            }
          } else {
            text = '🔒 [ข้อความเข้ารหัส — ยังไม่มีคีย์คู่สนทนา]';
          }
        } else {
          text = new TextDecoder('utf-8').decode(packet.payload);
        }

        const dedupKey = `std:${senderHex}:${packet.messageId.toString()}:${isEncrypted ? 'enc' : text}`;
        if (this.isDuplicatePacket(dedupKey, now)) {
          return; // Suppress duplicate standard packets
        }

        const initialTtl = isBroadcast ? 15 : 4;
        const hopsUsed = Math.max(1, initialTtl - packet.header.ttlHops + 1);
        const hopLabel = `${hopsUsed} ${hopsUsed === 1 ? 'Hop' : 'Hops'}${isEncrypted ? ' 🔒' : ''}`;

        const msgId = `d-${packet.messageId.toString()}`;
        const bcastId = `b-${packet.messageId.toString()}`;

        if (isBroadcast) {
          this.broadcastMessagesStore.update(msgs => {
            const existingIdx = msgs.findIndex(m => m.id === bcastId || (m.sender.includes(senderHex) && Math.abs(m.timestamp - now) < 5000));
            if (existingIdx >= 0) {
              if (msgs[existingIdx].text.length < text.length) {
                const next = [...msgs];
                next[existingIdx] = {
                  ...next[existingIdx],
                  text,
                  hops: hopLabel
                };
                this.savePersistedMessages(get(this.directMessagesStore), next);
                return next;
              }
              return msgs;
            }
            const next = [
              ...msgs,
              {
                id: bcastId,
                sender: `โหนด ${senderNodeId}`,
                text,
                time: timeStr,
                hops: hopLabel,
                timestamp: now
              }
            ];
            this.savePersistedMessages(get(this.directMessagesStore), next);
            return next;
          });
          this.triggerMessageAlert({
            id: bcastId,
            sender: `📢 ประกาศ (${senderNodeId})`,
            senderId: senderNodeId,
            text,
            time: timeStr,
            isBroadcast: true
          });
          // Multi-Hop Relay for Broadcast messages (deduplicated)
          this.relayPacketIfEligible(packet, senderHex, myPubHex);
        } else {
          peerDiscoveryManager.addFriendPeer(senderNodeId);
          const isCurrentlyChatting = activeRecip && activeRecip.toUpperCase().includes(senderHex.toUpperCase());
          const newMsg: IChatMessage = {
            id: msgId,
            sender: `โหนด ${senderNodeId}`,
            isSelf: false,
            text,
            time: timeStr,
            hops: hopLabel,
            recipientId: senderNodeId,
            timestamp: now,
            isUnread: !isCurrentlyChatting
          };

          this.directMessagesStore.update(msgs => {
            const existingIdx = msgs.findIndex(m => !m.isSelf && (m.id === newMsg.id || (m.sender.includes(senderHex) && Math.abs(m.timestamp - now) < 5000)));
            if (existingIdx >= 0) {
              if (msgs[existingIdx].text.length < newMsg.text.length) {
                const next = [...msgs];
                next[existingIdx] = {
                  ...next[existingIdx],
                  text: newMsg.text,
                  hops: newMsg.hops
                };
                this.savePersistedMessages(next, get(this.broadcastMessagesStore));
                return next;
              }
              return msgs;
            }
            const next = [...msgs, newMsg];
            this.recalculateUnreadCount(next);
            this.savePersistedMessages(next, get(this.broadcastMessagesStore));
            return next;
          });
          this.triggerMessageAlert({
            id: msgId,
            sender: `โหนด ${senderNodeId}`,
            senderId: senderNodeId,
            text,
            time: timeStr,
            isBroadcast: false
          });
        }
      } catch (err) {
        // Silently skip corrupted frame
      }
    }
  }

  public parseRecipientShortId(idStr: string): number {
    const hexMatch = idStr.match(/[0-9A-Fa-f]{4}/);
    if (hexMatch) return parseInt(hexMatch[0], 16);
    let hash = 0;
    for (let i = 0; i < idStr.length; i++) {
      hash = (hash * 31 + idStr.charCodeAt(i)) & 0xffff;
    }
    return hash || 0x4c55;
  }

  private getMySenderPubkeyHash(profile: ReturnType<AuthManager['getProfile']>): Uint8Array {
    try {
      if (profile.nodeId && /^[0-9a-fA-F]{4,}$/.test(profile.nodeId)) {
        const padded = profile.nodeId.padEnd(16, '0').slice(0, 16);
        const bytes = new Uint8Array(8);
        for (let i = 0; i < 8; i++) {
          bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
        }
        return bytes;
      }
      return CryptoEngine.computeKeyHash(profile.keyPair.publicKey);
    } catch {
      return profile.keyPair.publicKey.slice(0, 8);
    }
  }

  public sendDirectMessage(recipientId: string, text: string): boolean {
    peerDiscoveryManager.addFriendPeer(recipientId);
    const profile = this.auth.getProfile();
    const myPubHex = profile.nodeId.slice(0, 4).toUpperCase();
    let myNumericShortId = 0x47a1;
    try {
      const parsed = parseInt(profile.nodeId.slice(0, 4), 16);
      if (!isNaN(parsed) && parsed > 0) myNumericShortId = parsed;
    } catch {}

    const now = Date.now();
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const recipientShortId = this.parseRecipientShortId(recipientId);

    const recipientPubKey = this.getPeerPublicKey(recipientId);
    const shouldEncrypt = Boolean(recipientPubKey && recipientPubKey.length === 32);

    // Save outgoing message locally
    const outgoingMsg: IChatMessage = {
      id: `d-${now}`,
      sender: `ฉัน (#${myPubHex})`,
      isSelf: true,
      text,
      time: timeStr,
      hops: shouldEncrypt ? '1 Hop 🔒' : '1 Hop',
      recipientId,
      timestamp: now,
      isUnread: false
    };

    this.directMessagesStore.update(msgs => {
      const next = [...msgs, outgoingMsg];
      this.savePersistedMessages(next, get(this.broadcastMessagesStore));
      return next;
    });

    // Transmit Radio Packets (encrypted Standard TOG when key paired, otherwise standard/compact)
    try {
      const textEncoder = new TextEncoder();
      const plainBytes = textEncoder.encode(text);
      let wirePayload = plainBytes;
      let packetFlags = 0;

      if (shouldEncrypt && recipientPubKey) {
        const sessionKey = CryptoEngine.deriveSessionKey(profile.keyPair.privateKey, recipientPubKey);
        wirePayload = CryptoEngine.encrypt(plainBytes, sessionKey);
        packetFlags = ChatMessageManager.E2EE_FLAG_BIT;
      }

      const recipientHash = new Uint8Array(8);
      recipientHash[0] = (recipientShortId >> 8) & 0xff;
      recipientHash[1] = recipientShortId & 0xff;

      const directPacket: ITOGPacket = {
        header: {
          magic: TOG_MAGIC,
          version: 1,
          packetType: TOGPacketType.DIRECT_CHAT,
          ttlHops: 4,
          priority: TOGPriority.NORMAL,
          flags: packetFlags,
          reserved: 0
        },
        messageId: BigInt(now),
        senderPubkeyHash: this.getMySenderPubkeyHash(profile),
        recipientHash,
        targetH3Index: 0n,
        payloadLength: wirePayload.length,
        payload: wirePayload
      };

      const wireBytes = PacketSerializer.serialize(directPacket);

      // Enqueue into DTN BundleStore for cross-block Store-and-Forward if recipient is not directly reachable
      const peersNow = get(peerDiscoveryManager.getStore());
      const normalizedRecip = recipientId.toUpperCase();
      const recipientPeer = Array.from(peersNow.values()).find(
        (p) => p.shortNodeId.toUpperCase() === normalizedRecip && p.hasRealSignal
      );
      if (!recipientPeer) {
        this.bundleStore.storeBundle({
          id: `bundle-${now}`,
          bundleData: wireBytes,
          priority: 0x08,
          createdAt: now,
          expiresAt: now + HopGovernance.getExtendedTtl(false),
          hopCount: 0,
          isHopFrozen: false,
          destinationH3: 0n,
          triageLevel: 0x02,
          custodianNodeId: myPubHex
        });
      }

      // If message fits within 14 bytes (legacy BLE limit) AND not E2EE, send compact frame
      // If message is encrypted or > 14 bytes (e.g. Thai text), send standard TOG packet
      if (!shouldEncrypt && plainBytes.length <= 14) {
        const compactMsg: ICompactDirectChat = {
          senderShortId: myNumericShortId,
          recipientShortId,
          truncatedMsgId: (now & 0xffffffff) >>> 0,
          h3LowerRes9: 0,
          textPayload: text
        };
        const compactWire = PacketSerializer.serializeCompactDirectChat(compactMsg);
        this.dispatcher.transmitRadioPacket(compactWire, true);
      } else {
        this.dispatcher.transmitRadioPacket(wireBytes, true);
      }
      return true;
    } catch (err) {
      console.warn('Failed to transmit direct radio chat:', err);
      return false;
    }
  }

  public sendBroadcastMessage(text: string): boolean {
    const profile = this.auth.getProfile();
    let myNumericShortId = 0x47a1;
    try {
      const parsed = parseInt(profile.nodeId.slice(0, 4), 16);
      if (!isNaN(parsed) && parsed > 0) myNumericShortId = parsed;
    } catch {}

    const now = Date.now();
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const outgoingBcast: IBroadcastChatMessage = {
      id: `b-${now}`,
      sender: `ฉัน (#${profile.nodeId.slice(0, 4).toUpperCase()})`,
      text,
      time: timeStr,
      hops: '15 Hops (Max Broadcast)',
      timestamp: now
    };

    this.broadcastMessagesStore.update(msgs => {
      const next = [...msgs, outgoingBcast];
      this.savePersistedMessages(get(this.directMessagesStore), next);
      return next;
    });

    try {
      const textEncoder = new TextEncoder();
      const payloadBytes = textEncoder.encode(text);

      const bcastPacket: ITOGPacket = {
        header: {
          magic: TOG_MAGIC,
          version: 1,
          packetType: TOGPacketType.GROUP_CHAT,
          ttlHops: 15,
          priority: TOGPriority.NORMAL,
          flags: 0,
          reserved: 0
        },
        messageId: BigInt(now),
        senderPubkeyHash: this.getMySenderPubkeyHash(profile),
        recipientHash: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
        targetH3Index: 0n,
        payloadLength: payloadBytes.length,
        payload: payloadBytes
      };

      const wireBytes = PacketSerializer.serialize(bcastPacket);

      if (payloadBytes.length <= 14) {
        const compactMsg: ICompactDirectChat = {
          senderShortId: myNumericShortId,
          recipientShortId: 0xffff,
          truncatedMsgId: (now & 0xffffffff) >>> 0,
          h3LowerRes9: 0,
          textPayload: text
        };
        const compactWire = PacketSerializer.serializeCompactDirectChat(compactMsg);
        this.dispatcher.transmitRadioPacket(compactWire, true);
      } else {
        this.dispatcher.transmitRadioPacket(wireBytes, true);
      }
      return true;
    } catch (err) {
      console.warn('Failed to transmit broadcast radio packet:', err);
      return false;
    }
  }
}

export const chatMessageManager = new ChatMessageManager();
export const directMessagesStore = chatMessageManager.getDirectMessagesStore();
export const broadcastMessagesStore = chatMessageManager.getBroadcastMessagesStore();
export const unreadChatCountStore = chatMessageManager.getUnreadCountStore();
