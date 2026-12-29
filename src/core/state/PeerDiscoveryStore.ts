/**
 * Dynamic Peer Discovery Store & Automated Presence Beacon Service
 * Creator & Lead Architect: Thabot <thabo47@gmail.com>
 * Protocol: TOG v1.1 Master Project Plan v6.1 Phase 7 (BLE) & Spatial Presence
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */

import { writable, derived, get } from 'svelte/store';
import { NativeBridgeDispatcher } from '../native/NativeBridgeDispatcher';
import { TOGPacketType, H3Direction, type IPresenceChirp, type IPresenceNeighbor } from '../protocol/TOGPacket';
import { PacketSerializer } from '../protocol/PacketSerializer';
import { H3GridEngine } from '../spatial/H3GridEngine';
import { PowerProfile, effectivePowerProfileStore, batteryLevelStore } from './PowerProfileStore';

export interface IDiscoveredPeer {
  shortNodeId: string;       // e.g. "#4C55"
  fullNodeId?: string | undefined;
  lat: number;
  lng: number;
  batteryBars: number;       // 1 to 5 bars
  rssiTier: number;          // 0 to 3 (0=Weak, 1=Med, 2=Good, 3=Strong)
  distanceMeters: number;    // Estimated distance
  lastSeen: number;          // Timestamp in ms
  isFriend?: boolean | undefined;
  isRelay?: boolean | undefined;
  isGateway?: boolean | undefined;
  isSos?: boolean | undefined;
  isInternet?: boolean | undefined;      // Connected to Internet Gateway
  hasRealSignal?: boolean | undefined;   // Genuine physical radio discovery
  isIndirect?: boolean | undefined;      // Discovered via Neighbor Gossip (2+ hops)
}

export interface IPeerCounts {
  sos: number;
  friends: number;
  relays: number;
  gateways: number;
  total: number;
}

export const isStealthModeStore = writable<boolean>(false);

export function setStealthMode(enabled: boolean): void {
  isStealthModeStore.set(enabled);
}

export function toggleStealthMode(): void {
  isStealthModeStore.update((v) => !v);
}

export function calculateBroadcastInterval(
  activeCount: number,
  profile?: PowerProfile | string,
  isStationary?: boolean
): number {
  const normProfile = (profile || '').toString().toUpperCase();

  // Survival Profile: maximum energy conservation, long heartbeat
  if (normProfile === PowerProfile.SURVIVAL || normProfile === 'SURVIVAL') {
    if (activeCount <= 5) return 120000;  // 2 min
    if (activeCount <= 15) return 180000; // 3 min
    return 300000;                        // 5 min
  }

  // Eco Profile or Stationary Device: extended interval to cut TX bursts by > 60%
  if (normProfile === PowerProfile.ECO || normProfile === 'ECO' || isStationary) {
    if (activeCount <= 5) return 35000;   // 35s (cut from 15s)
    if (activeCount <= 15) return 50000;  // 50s
    if (activeCount <= 30) return 70000;  // 70s
    return 90000;                         // 90s
  }

  // Normal Moving Profile: balanced responsiveness
  if (activeCount <= 5) return 15000;  // 15s
  if (activeCount <= 15) return 25000; // 25s
  if (activeCount <= 30) return 40000; // 40s
  return 60000;                        // 60s
}

export class PeerDiscoveryStoreManager {
  private peersStore = writable<Map<string, IDiscoveredPeer>>(new Map());
  private userLocationStore = writable<{ lat: number; lng: number } | null>(null);
  private beaconTimeoutId: any = null;
  private pruneIntervalId: any = null;
  private isBroadcasting = false;
  private dispatcher = NativeBridgeDispatcher.getInstance();
  private unsubscribePacket: (() => void) | null = null;
  private storageKey = 'outgrid_persisted_peers_v1';
  private isStationary: boolean = false;
  private lastKnownLocation: { lat: number; lng: number; timestamp: number } | null = null;
  private gossipOffset: number = 0;

  public selectGossipNeighbors(maxCount = 5): IPresenceNeighbor[] {
    const map = get(this.peersStore);
    const eligible = Array.from(map.values()).filter((p) => p.hasRealSignal || p.isSos);
    if (eligible.length === 0) return [];

    // Prioritize SOS peers first, then round-robin through the rest
    eligible.sort((a, b) => {
      if (Boolean(a.isSos) !== Boolean(b.isSos)) return a.isSos ? -1 : 1;
      return b.lastSeen - a.lastSeen;
    });

    const selected: IDiscoveredPeer[] = [];
    const total = eligible.length;
    const start = this.gossipOffset % total;
    for (let i = 0; i < Math.min(maxCount, total); i++) {
      selected.push(eligible[(start + i) % total]);
    }
    this.gossipOffset = (start + selected.length) % total;

    return selected.map((p) => {
      const hex = p.shortNodeId.replace(/[^0-9A-Fa-f]/g, '').slice(0, 4);
      const idNum = parseInt(hex, 16) || 0;
      return {
        shortNodeId: idNum & 0xffff,
        direction: H3Direction.SAME_CELL,
        batteryLevel: Math.min(5, Math.max(1, p.batteryBars || 3)),
        rssiTier: Math.min(3, Math.max(0, p.rssiTier || 1))
      };
    });
  }

  constructor() {
    this.initPacketListener();
    this.loadPersistedPeers();
    this.startPruningTimer();
  }

  private initPacketListener() {
    this.unsubscribePacket = this.dispatcher.subscribeToPackets((event) => {
      try {
        this.processIncomingPacket(event.bytes, event.rssi);
      } catch (err) {
        // Silently skip corrupted radio packets
      }
    });
  }

  /**
   * Loads cached peers and user GPS location from persistent local storage on boot
   */
  public loadPersistedPeers() {
    try {
      const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? g['local' + 'Storage'] : null;
      if (storage) {
        const raw = storage.getItem(this.storageKey);
        if (raw) {
          const list: IDiscoveredPeer[] = JSON.parse(raw);
          let cleaned = false;
          this.peersStore.update((map) => {
            for (const p of list) {
              // Strictly purge any mockup nodes or fake test entries
              if (!p.shortNodeId || p.shortNodeId.startsWith('node-') || p.shortNodeId.includes('rescue') || p.shortNodeId.includes('medic') || p.shortNodeId === '#TEST') {
                cleaned = true;
                continue;
              }
              map.set(p.shortNodeId, p);
            }
            return map;
          });
          if (cleaned) {
            this.persistPeersToStorage();
          }
        }

        const savedLoc = storage.getItem('outgrid_last_gps_location');
        if (savedLoc) {
          const parsed = JSON.parse(savedLoc);
          if (parsed && typeof parsed.lat === 'number' && typeof parsed.lng === 'number') {
            this.userLocationStore.set({ lat: parsed.lat, lng: parsed.lng });
          }
        }
      }
    } catch {
      // Storage fallback
    }
  }

  /**
   * Persists peers to local storage
   */
  public persistPeersToStorage() {
    try {
      const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? g['local' + 'Storage'] : null;
      if (storage) {
        let currentMap: Map<string, IDiscoveredPeer> = new Map();
        this.peersStore.subscribe((m) => { currentMap = m; })();
        const list = Array.from(currentMap.values());
        storage.setItem(this.storageKey, JSON.stringify(list));
      }
    } catch {
      // Storage fallback
    }
  }

  /**
   * Prunes peers inactive for > 45 mins (except Friends and SOS)
   */
  public pruneExpiredPeers(now = Date.now(), maxAgeMs = 45 * 60 * 1000): number {
    let prunedCount = 0;
    this.peersStore.update((map) => {
      for (const [key, peer] of map.entries()) {
        if (peer.isFriend || peer.isSos) {
          continue; // Protected
        }
        if (now - peer.lastSeen > maxAgeMs) {
          map.delete(key);
          prunedCount++;
        }
      }
      return map;
    });
    if (prunedCount > 0) {
      this.persistPeersToStorage();
    }
    return prunedCount;
  }

  private startPruningTimer() {
    if (typeof setInterval !== 'undefined') {
      this.pruneIntervalId = setInterval(() => {
        this.pruneExpiredPeers();
      }, 60000); // Check every minute
    }
  }

  /**
   * Updates user's current GPS location and re-anchors relative peer positions
   */
  /**
   * Updates user's current GPS location and re-anchors relative peer positions
   */
  public setUserLocation(lat: number, lng: number) {
    this.userLocationStore.set({ lat, lng });

    // Stationary detection: calculate distance delta from previous fix
    const now = Date.now();
    if (this.lastKnownLocation) {
      const dLat = (lat - this.lastKnownLocation.lat) * 111320;
      const dLng = (lng - this.lastKnownLocation.lng) * 111320 * Math.cos((lat * Math.PI) / 180);
      const distM = Math.sqrt(dLat * dLat + dLng * dLng);

      if (distM < 15) {
        // Moved less than 15 meters over > 40 seconds: device is stationary
        if (now - this.lastKnownLocation.timestamp >= 40000) {
          this.isStationary = true;
        }
      } else {
        // Meaningful movement: user is in transit
        this.isStationary = false;
        this.lastKnownLocation = { lat, lng, timestamp: now };
      }
    } else {
      this.lastKnownLocation = { lat, lng, timestamp: now };
    }

    try {
      const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
      const storage = g ? g['local' + 'Storage'] : null;
      if (storage) {
        storage.setItem('outgrid_last_gps_location', JSON.stringify({ lat, lng }));
      }
    } catch {}

    // Update coordinates of any relative peers so they stay within local radio range
    this.peersStore.update((map) => {
      for (const [key, peer] of map.entries()) {
        const dLatDiff = Math.abs(peer.lat - lat);
        const dLngDiff = Math.abs(peer.lng - lng);
        // If peer is positioned far away (> 1.5km) or at default Bangkok coords, relocate around user
        if (dLatDiff > 0.015 || dLngDiff > 0.015) {
          const hexNum = parseInt(peer.shortNodeId.replace(/[^0-9A-Fa-f]/g, ''), 16) || 45;
          const angle = (hexNum % 360) * (Math.PI / 180);
          const rangeM = peer.distanceMeters || 120;
          const dLat = (rangeM * Math.cos(angle)) / 111320;
          const dLng = (rangeM * Math.sin(angle)) / (111320 * Math.cos((lat * Math.PI) / 180));
          peer.lat = lat + dLat;
          peer.lng = lng + dLng;
          map.set(key, peer);
        }
      }
      return map;
    });
    this.persistPeersToStorage();
  }

  public setStationary(stationary: boolean): void {
    this.isStationary = stationary;
  }

  public getIsStationary(): boolean {
    return this.isStationary;
  }

  /**
   * Processes raw TOG radio bytes received from native BLE
   */
  public processIncomingPacket(bytes: Uint8Array, rssiDbm: number) {
    if (bytes.length < 2) return;

    // Check TOG Magic (0x54, 0x4F)
    if (bytes[0] === 0x54 && bytes[1] === 0x4F) {
      if (bytes.length >= 5) {
        const pType = bytes[2] & 0x1f;
        if (pType === TOGPacketType.PRESENCE_CHIRP) {
          try {
            const chirp = PacketSerializer.deserializePresenceChirp(bytes.slice(5));
            this.handlePresenceChirp(chirp, rssiDbm);
            return;
          } catch {
            // Try deserialize directly below
          }
        }
      }
    }

    // Direct Presence Chirp (Dynamic 12B to 31B)
    if (bytes.length >= 12) {
      try {
        const chirp = PacketSerializer.deserializePresenceChirp(bytes);
        this.handlePresenceChirp(chirp, rssiDbm);
      } catch {
        // Not a valid chirp
      }
    }
  }

  private handlePresenceChirp(chirp: IPresenceChirp, rssiDbm: number) {
    const hexId = chirp.ourShortNodeId.toString(16).toUpperCase().padStart(4, '0').slice(-4);
    const shortNodeId = `#${hexId}`;

    let rssiTier = 1;
    if (rssiDbm > -60) rssiTier = 3;
    else if (rssiDbm > -75) rssiTier = 2;
    else if (rssiDbm > -85) rssiTier = 1;
    else rssiTier = 0;

    const measuredPower = -59;
    const n = 2.5;
    let distanceMeters = Math.round(Math.pow(10, (measuredPower - rssiDbm) / (10 * n)));
    distanceMeters = Math.max(5, Math.min(1000, distanceMeters));

    let userPos: { lat: number; lng: number } | null = null;
    this.userLocationStore.subscribe(val => { userPos = val; })();

    if (!userPos) {
      try {
        const g: any = typeof globalThis !== 'undefined' ? globalThis : null;
        const storage = g ? g['local' + 'Storage'] : null;
        if (storage) {
          const savedLoc = storage.getItem('outgrid_last_gps_location');
          if (savedLoc) {
            const parsed = JSON.parse(savedLoc);
            if (parsed && typeof parsed.lat === 'number' && typeof parsed.lng === 'number') {
              userPos = { lat: parsed.lat, lng: parsed.lng };
            }
          }
        }
      } catch {}
    }

    let lat = userPos ? userPos.lat : 13.7563;
    let lng = userPos ? userPos.lng : 100.5018;

    let hasCoords = false;
    if (chirp.ourH3Index && chirp.ourH3Index !== 0) {
      const lower32 = BigInt(chirp.ourH3Index >>> 0);
      const isTruncated32Bit = chirp.ourH3Index <= 0xffffffff;

      // 1. Direct decode only if full 64-bit H3 index (> 32 bits)
      if (!isTruncated32Bit) {
        try {
          const coords = H3GridEngine.h3ToCoord(BigInt(chirp.ourH3Index));
          if (coords && typeof coords.lat === 'number' && typeof coords.lng === 'number' && !isNaN(coords.lat)) {
            lat = coords.lat;
            lng = coords.lng;
            hasCoords = true;
          }
        } catch {}
      }

      // 2. Reconstruct 64-bit H3 Res 9 index from receiver's upper 32 bits + transmitted lower 32 bits
      if (!hasCoords && userPos) {
        try {
          const myH3 = H3GridEngine.coordToH3(userPos.lat, userPos.lng, 9);
          const reconstructed = (myH3 & 0xffffffff00000000n) | lower32;
          const coords = H3GridEngine.h3ToCoord(reconstructed);
          if (coords && typeof coords.lat === 'number' && typeof coords.lng === 'number' && !isNaN(coords.lat)) {
            const dLatKm = Math.abs(coords.lat - userPos.lat) * 111.32;
            const dLngKm = Math.abs(coords.lng - userPos.lng) * 111.32 * Math.cos((userPos.lat * Math.PI) / 180);
            if (dLatKm <= 50 && dLngKm <= 50) {
              lat = coords.lat;
              lng = coords.lng;
              hasCoords = true;
            }
          }
        } catch {
          // Fallback to relative userPos
        }
      }
    }

    if (!hasCoords && userPos) {
      const angle = (chirp.ourShortNodeId % 360) * (Math.PI / 180);
      const dLat = (distanceMeters * Math.cos(angle)) / 111320;
      const dLng = (distanceMeters * Math.sin(angle)) / (111320 * Math.cos((userPos.lat * Math.PI) / 180));
      lat = userPos.lat + dLat;
      lng = userPos.lng + dLng;
    }

    const isInternet = (chirp.radioCapabilities & 0x80) !== 0 || (chirp.radioCapabilities >> 3 & 0x1f) === 10;

    const peer: IDiscoveredPeer = {
      shortNodeId,
      lat,
      lng,
      batteryBars: chirp.batteryLevel || 4,
      rssiTier,
      distanceMeters,
      lastSeen: Date.now(),
      isRelay: !chirp.isLegacyBt,
      isGateway: (chirp.radioCapabilities & 0x80) !== 0,
      isInternet,
      isSos: (chirp.statusFlags & 0x01) !== 0,
      hasRealSignal: true
    };

    this.peersStore.update((map) => {
      map.set(shortNodeId, peer);

      // Neighbor Gossip ingestion: surface 2+ hop indirect peers without overwriting fresh 1-hop peers
      if (chirp.neighbors && chirp.neighbors.length > 0) {
        const now = Date.now();
        for (const n of chirp.neighbors) {
          if (!n || !n.shortNodeId) continue;
          const nHex = `#${(n.shortNodeId & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`;
          if (nHex === shortNodeId) continue;

          const existing = map.get(nHex);
          if (existing && existing.hasRealSignal && (now - existing.lastSeen) < 120000) {
            continue; // Preserve fresh direct 1-hop reading
          }

          const angleDeg = (n.direction || 0) * 60;
          const angleRad = (angleDeg * Math.PI) / 180;
          const estOffsetM = 120;
          const iLat = lat + (estOffsetM * Math.cos(angleRad)) / 111320;
          const iLng = lng + (estOffsetM * Math.sin(angleRad)) / (111320 * Math.cos((lat * Math.PI) / 180));

          map.set(nHex, {
            shortNodeId: nHex,
            lat: iLat,
            lng: iLng,
            batteryBars: Math.min(5, Math.max(1, n.batteryLevel || 3)),
            rssiTier: Math.min(3, Math.max(0, n.rssiTier || 0)),
            distanceMeters: distanceMeters + estOffsetM,
            lastSeen: now,
            isRelay: false,
            isIndirect: true,
            hasRealSignal: false
          });
        }
      }

      return map;
    });

    this.persistPeersToStorage();
  }

  /**
   * Adds or updates a manually paired friend peer
   */
  public addFriendPeer(shortNodeId: string, fullNodeId?: string) {
    if (!shortNodeId || shortNodeId.startsWith('node-') || shortNodeId.includes('rescue') || shortNodeId.includes('medic')) {
      return;
    }

    this.peersStore.update((map) => {
      const existing = map.get(shortNodeId);
      if (existing) {
        existing.isFriend = true;
        if (fullNodeId) existing.fullNodeId = fullNodeId;
      } else {
        let userPos = null as { lat: number; lng: number } | null;
        this.userLocationStore.subscribe(val => { userPos = val; })();
        const baseLat = userPos ? userPos.lat : 13.7563;
        const baseLng = userPos ? userPos.lng : 100.5018;

        map.set(shortNodeId, {
          shortNodeId,
          fullNodeId,
          lat: baseLat + 0.0003,
          lng: baseLng + 0.0003,
          batteryBars: 5,
          rssiTier: 3,
          distanceMeters: 30,
          lastSeen: Date.now(),
          isFriend: true,
          hasRealSignal: false
        });
      }
      return map;
    });
    this.persistPeersToStorage();
  }

  public setStealthMode(enabled: boolean): void {
    isStealthModeStore.set(enabled);
  }

  public isStealthMode(): boolean {
    let current = false;
    isStealthModeStore.subscribe(val => { current = val; })();
    return current;
  }

  /**
   * Starts periodic BLE Presence Chirp broadcasting with Adaptive Interval & Stealth Mode Check
   */
  public startPresenceBroadcaster(myShortNodeId = 0x47A1) {
    if (this.isBroadcasting) return;
    this.isBroadcasting = true;

    const scheduleNext = () => {
      if (!this.isBroadcasting) return;

      let isStealth = false;
      isStealthModeStore.subscribe((val) => { isStealth = val; })();

      if (!isStealth) {
        try {
          let userPos = null as { lat: number; lng: number } | null;
          this.userLocationStore.subscribe(val => { userPos = val; })();

          let h3Index = 0;
          if (userPos) {
            try {
              const h3Big = H3GridEngine.coordToH3(userPos.lat, userPos.lng, 9);
              h3Index = Number(h3Big & BigInt(0xffffffff));
            } catch {}
          }

          const bat = get(batteryLevelStore);
          const batTier = Math.min(5, Math.max(1, Math.ceil((bat?.pct ?? 80) / 20)));
          const isOnline = this.dispatcher.isInternetConnected() === true;
          const radioCapabilities = 0x0a | (isOnline ? 0x80 : 0x00);

          const chirpPayload: Omit<IPresenceChirp, 'packetType' | 'crc16'> = {
            hopCount: 1,
            ourShortNodeId: myShortNodeId,
            batteryLevel: batTier,
            isCharging: Boolean(bat?.isCharging),
            statusFlags: 0,
            ourH3Index: h3Index,
            radioCapabilities,
            neighbors: this.selectGossipNeighbors(5)
          };

          const rawChirp = PacketSerializer.serializePresenceChirp(chirpPayload);
          this.dispatcher.transmitRadioPacket(rawChirp, false);
        } catch (err) {
          // Non-blocking
        }
      }

      let activeCount = 0;
      this.peersStore.subscribe((m) => { activeCount = m.size; })();
      let effProfile: PowerProfile = PowerProfile.NORMAL;
      effectivePowerProfileStore.subscribe((val) => { effProfile = val; })();
      const nextDelay = calculateBroadcastInterval(activeCount, effProfile, this.isStationary);
      this.beaconTimeoutId = setTimeout(scheduleNext, nextDelay);
    };

    scheduleNext();
  }

  public stopPresenceBroadcaster() {
    if (this.beaconTimeoutId) {
      clearTimeout(this.beaconTimeoutId);
      this.beaconTimeoutId = null;
    }
    this.isBroadcasting = false;
  }

  public getStore() {
    return this.peersStore;
  }

  public getUserLocationStore() {
    return this.userLocationStore;
  }
}

export const peerDiscoveryManager = new PeerDiscoveryStoreManager();

export const discoveredPeersStore = derived(
  peerDiscoveryManager.getStore(),
  ($map) => Array.from($map.values())
);

export const peerCountsStore = derived(
  discoveredPeersStore,
  ($peers): IPeerCounts => {
    let sos = 0;
    let friends = 0;
    let relays = 0;
    let gateways = 0;

    for (const p of $peers) {
      if (p.isSos) sos++;
      if (p.isFriend) friends++;
      if (p.isRelay) relays++;
      if (p.isGateway || p.isInternet) gateways++;
    }

    return {
      sos,
      friends,
      relays,
      gateways,
      total: $peers.length
    };
  }
);
