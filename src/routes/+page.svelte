<script lang="ts">
  import { base } from '$app/paths';
  import 'leaflet/dist/leaflet.css';
  import OneTapSos from '../ui/components/OneTapSos.svelte';
  import CrisisFeed from '../ui/components/CrisisFeed.svelte';
  import DonationDashboard from '../ui/components/DonationDashboard.svelte';
  import HelpManualScreen from '../ui/components/HelpManualScreen.svelte';
  import SosMapView from '../ui/components/SosMapView.svelte';
  import NetworkStatusBar from '../ui/components/NetworkStatusBar.svelte';
  import BottomNavigationBar from '../ui/components/BottomNavigationBar.svelte';
  import HamburgerDrawer from '../ui/components/HamburgerDrawer.svelte';
  import RescueRadarHud from '../ui/components/RescueRadarHud.svelte';
  import { onMount, onDestroy } from 'svelte';
  import MeshChatScreen from '../ui/components/MeshChatScreen.svelte';
  import FriendsScreen from '../ui/components/FriendsScreen.svelte';
  import IncomingSosBanner, { type IIncomingSosAlert } from '../ui/components/IncomingSosBanner.svelte';
  import AuthProfileScreen from '../ui/components/AuthProfileScreen.svelte';
  import { CrisisUrgency, type ICrisisFeedItem } from '../core/feed/CrisisFeedManager';
  import { i18n } from '../core/i18n/I18nStore';
  import {
    discoveredPeersStore,
    peerCountsStore,
    peerDiscoveryManager
  } from '../core/state/PeerDiscoveryStore';
  import { unreadChatCountStore, chatMessageManager, incomingMessageAlertStore } from '../core/state/ChatMessageStore';
  import { CloudRelayClient } from '../core/network/CloudRelayClient';
  import { WebRtcSignalingClient } from '../core/network/WebRtcSignalingClient';
  import { WebRtcP2pManager } from '../core/network/WebRtcP2pManager';
  import { AuthManager } from '../core/auth/AuthManager';
  import { OneTapSosEngine, SosStatusCategory } from '../core/state/OneTapSosEngine';
  import { NativeBridgeDispatcher } from '../core/native/NativeBridgeDispatcher';
  import { PacketSerializer } from '../core/protocol/PacketSerializer';
  import { TOGPacketType } from '../core/protocol/TOGPacket';
  import { H3DeltaCompressor } from '../core/spatial/H3DeltaCompressor';
  import {
    powerProfileManager,
    effectivePowerProfileStore,
    PowerProfile
  } from '../core/state/PowerProfileStore';

  const translations = i18n.translations;

  let activeTab: 'map' | 'sos' | 'chat' | 'manual' | 'feed' | 'donation' | 'friends' | 'profile' = 'map';
  let isUltraSurvival = false;
  $: isUltraSurvival = $effectivePowerProfileStore === PowerProfile.SURVIVAL;
  let isDrawerOpen = false;
  let showBatteryModal = false;
  let isBatteryBannerDismissed = false;
  let activeRadarTarget: any = null;
  let incomingSosBannerRef: IncomingSosBanner;

  // Dynamic version label
  const appVersion: string = import.meta.env.VITE_APP_VERSION ?? '1.1.0';
  const commitSha: string = import.meta.env.VITE_APP_COMMIT ?? 'local';
  const versionLabel = `TOG v1.1 Wire`;

  let auth = new AuthManager();
  let myProfile = auth.getProfile();
  let targetChatPeer: { peerId: string; peerName: string } | null = null;
  let isSosDispatching = false;
  let unsubscribeRadioSos: (() => void) | null = null;

  // Real SOS targets visible on the map
  const demoSosTargets: Array<{
    id: string;
    lat: number;
    lng: number;
    category: string;
    distanceMeters?: number;
    floor?: number;
  }> = [];

  // Active Emergency Crisis Feed items
  let activeCrisisFeedItems: ICrisisFeedItem[] = [
    {
      id: 'feed-init-01',
      senderAuthority: 'ปภ. (DDPM Disaster Control)',
      senderPubkey: new Uint8Array(32),
      urgency: CrisisUrgency.WARNING,
      title: 'เตรียมพร้อมรับมือสถานการณ์ฉุกเฉินระดับชุมชน',
      content: 'ระบบ OutGrid Mesh พร้อมทำงานในโหมดออฟไลน์ไร้คลื่นอินเทอร์เน็ต สามารถส่งสัญญาณ SOS และคุยวิทยุได้ 24 ชม.',
      timestamp: Date.now(),
      signature: new Uint8Array(64),
      isVerified: true
    }
  ];

  function openRadarForTarget(target: any) {
    activeRadarTarget = target;
  }

  let previousTab: 'map' | 'sos' | 'chat' | 'manual' | 'feed' | 'donation' | 'friends' = 'map';

  function openProfile() {
    if (activeTab !== 'profile') {
      previousTab = activeTab as any;
      activeTab = 'profile';
    }
  }

  function toggleProfile() {
    if (activeTab === 'profile') {
      activeTab = previousTab || 'map';
    } else {
      previousTab = activeTab as any;
      activeTab = 'profile';
    }
  }

  function closeProfile() {
    activeTab = previousTab || 'map';
  }

  function handleBottomTabChange(e: CustomEvent<{ tab: 'map' | 'chat' | 'sos' | 'manual' | 'friends' | 'profile' }>) {
    if (e.detail.tab !== 'profile') {
      previousTab = e.detail.tab as any;
    }
    activeTab = e.detail.tab;
  }

  function handleStartDirectChat(e: CustomEvent<{ peerId: string; peerName: string }>) {
    targetChatPeer = { peerId: e.detail.peerId, peerName: e.detail.peerName };
    activeTab = 'chat';
  }

  function getSosCategoryThaiLabel(cat: SosStatusCategory | string): string {
    switch (cat) {
      case SosStatusCategory.NEED_BOAT: return '🌊 น้ำท่วมติดค้าง (ต้องการเรือด่วน)';
      case SosStatusCategory.TRAPPED_RUBBLE: return '🏚️ ติดใต้ซากอาคาร (ต้องการกู้ภัย)';
      case SosStatusCategory.GENERAL_EMERGENCY: return '🩺 บาดเจ็บสาหัส (ต้องการแพทย์/พยาบาล)';
      case SosStatusCategory.OXYGEN_DEPLETION: return '🔥 ไฟไหม้/ควัน (ขาดอากาศ)';
      case SosStatusCategory.VULNERABLE_CHILD_ELDERLY: return '👶 มีเด็ก/คนชรา/ผู้ป่วยติดเตียง';
      default: return '🚨 ขอความช่วยเหลือฉุกเฉิน';
    }
  }

  function triggerIncomingSosAlert(alertObj: IIncomingSosAlert) {
    incomingSosBannerRef?.handleIncomingSosPacket(alertObj);
    const existingIdx = demoSosTargets.findIndex(t => t.id === alertObj.id);
    if (existingIdx >= 0) {
      demoSosTargets[existingIdx] = { ...alertObj };
    } else {
      demoSosTargets.push({ ...alertObj });
    }
    const dispatcher = NativeBridgeDispatcher.getInstance();
    dispatcher.wakeScreenForEmergency();
    dispatcher.playAudibleAlarm();
    dispatcher.vibrateSosPattern();

    // Auto-ingest into Emergency Crisis Feed
    const feedItem: ICrisisFeedItem = {
      id: `crisis-${alertObj.id}`,
      senderAuthority: `โหนดวิทยุกู้ภัย (${alertObj.senderNodeId})`,
      senderPubkey: new Uint8Array(32),
      urgency: CrisisUrgency.EVACUATE_IMMEDIATE,
      title: `🚨 ขอความช่วยเหลือเร่งด่วน: ${alertObj.category}`,
      content: `ตรวจพบสัญญาณ SOS ผ่านคลื่นวิทยุ BLE ระยะห่างประมาณ ~${alertObj.distanceMeters} ม. พิกัด (${alertObj.lat.toFixed(4)}, ${alertObj.lng.toFixed(4)})`,
      timestamp: alertObj.timestamp,
      signature: new Uint8Array(64),
      isVerified: false
    };
    activeCrisisFeedItems = [feedItem, ...activeCrisisFeedItems];
  }

  function handleIncomingSosRadio(bytes: Uint8Array, rssi: number) {
    if (bytes.length < 5) return;
    const now = Date.now();
    const measuredPower = -59;
    const n = 2.5;
    let dist = Math.round(Math.pow(10, (measuredPower - rssi) / (10 * n)));
    dist = Math.max(5, Math.min(2500, dist));

    // 1. Packets starting with TOG Magic (0x544F)
    if (bytes[0] === 0x54 && bytes[1] === 0x4F) {
      const pType = bytes[2] & 0x1f;
      if (pType === TOGPacketType.SOS_BEACON) {
        // 1A. Compact SOS Beacon (21 Bytes) - Legacy BLE Advertising Format
        if (bytes.length === 21) {
          try {
            const compact = PacketSerializer.deserializeCompactSOS(bytes);
            const decomp = H3DeltaCompressor.decompress(compact.h3Index, {
              deltaX: compact.deltaX,
              deltaY: compact.deltaY
            });
            const catEnum = OneTapSosEngine.decodeCategory(compact.statusFlags);
            const catLabel = getSosCategoryThaiLabel(catEnum);
            const alertObj: IIncomingSosAlert = {
              id: `sos-compact-${compact.h3Index.toString(16)}-${compact.seqId}`,
              senderNodeId: `โหนดวิทยุใกล้เคียง`,
              lat: decomp.lat,
              lng: decomp.lng,
              distanceMeters: dist,
              category: catLabel,
              timestamp: now
            };
            triggerIncomingSosAlert(alertObj);
            return;
          } catch (err) {
            console.warn('Failed to parse Compact SOS packet:', err);
          }
        }

        // 1B. Standard TOG Packet (>= 39 Bytes)
        if (bytes.length >= 39) {
          try {
            const packet = PacketSerializer.deserialize(bytes);
            let senderHex = Array.from(packet.senderPubkeyHash).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 4).toUpperCase();
            if (!senderHex) senderHex = 'NODE';
            const senderNodeId = `#${senderHex}`;

            const myPubHex = (myProfile.nodeId || '').slice(0, 4).toUpperCase();
            if (senderHex === myPubHex) return;

            let lat = 13.7563;
            let lng = 100.5018;
            let cat = 'เหตุฉุกเฉินทั่วไป';

            if (packet.payload.length >= 6) {
              const view = new DataView(packet.payload.buffer, packet.payload.byteOffset, packet.payload.byteLength);
              const deltaX = view.getInt16(0, false);
              const deltaY = view.getInt16(2, false);
              const decomp = H3DeltaCompressor.decompress(packet.targetH3Index, { deltaX, deltaY });
              lat = decomp.lat;
              lng = decomp.lng;
              const catEnum = OneTapSosEngine.decodeCategory(packet.payload[5]);
              cat = getSosCategoryThaiLabel(catEnum);
            }

            const alertObj: IIncomingSosAlert = {
              id: `sos-${packet.messageId.toString()}`,
              senderNodeId,
              lat,
              lng,
              distanceMeters: dist,
              category: cat,
              timestamp: now
            };
            triggerIncomingSosAlert(alertObj);
            return;
          } catch (err) {
            console.warn('Failed to parse incoming SOS packet:', err);
          }
        }
      }
    }

    // 2. Fixed 10-byte Canned Emergency Status Packet
    if (bytes.length === 10) {
      try {
        const canned = PacketSerializer.deserializeCannedEmergency(bytes);
        const senderHex = canned.senderShortId.toString(16).padStart(4, '0').toUpperCase();
        const senderNodeId = `#${senderHex}`;

        const myPubHex = (myProfile.nodeId || '').slice(0, 4).toUpperCase();
        if (senderHex === myPubHex) return;

        const catLabel = OneTapSosEngine.getCannedStatusLabel(canned.statusCode);

        const alertObj: IIncomingSosAlert = {
          id: `canned-${canned.senderShortId}-${canned.sequenceId}`,
          senderNodeId,
          lat: 13.7563,
          lng: 100.5018,
          distanceMeters: dist,
          category: catLabel,
          timestamp: now
        };
        triggerIncomingSosAlert(alertObj);
        return;
      } catch (err) {
        console.warn('Failed to parse incoming Canned Emergency packet:', err);
      }
    }
  }

  function handleTriggerSos(category: SosStatusCategory = SosStatusCategory.GENERAL_EMERGENCY) {
    if (isSosDispatching) return;
    isSosDispatching = true;

    try {
      let currentLat = 13.7563;
      let currentLng = 100.5018;

      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const savedLoc = window.localStorage.getItem('outgrid_last_gps_location');
          if (savedLoc) {
            const parsed = JSON.parse(savedLoc);
            if (parsed.lat && parsed.lng) {
              currentLat = parsed.lat;
              currentLng = parsed.lng;
            }
          }
        }
      } catch {}

      const senderPubkeyHash = myProfile.keyPair.publicKey.slice(0, 8);
      let numericNodeId = 0x47a1;
      try {
        const parsed = parseInt(myProfile.nodeId.slice(0, 4), 16);
        if (!isNaN(parsed) && parsed > 0) numericNodeId = parsed;
      } catch {}

      const dispatcher = NativeBridgeDispatcher.getInstance();
      const now = Date.now();
      const seqId = (now & 0xff);
      const catLabel = getSosCategoryThaiLabel(category);

      // 1. Transmit Compact 21-byte SOS Beacon (Strictly fits BLE 31-byte advertising boundary)
      const compactSosWire = OneTapSosEngine.createCompactSosBeacon({
        lat: currentLat,
        lng: currentLng,
        batteryLevel: 95,
        category,
        senderPubkeyHash
      }, seqId);
      dispatcher.transmitRadioPacket(compactSosWire, true);

      // 2. Transmit Canned Emergency Packet (10 bytes) containing our sender Short ID
      const cannedWire = OneTapSosEngine.createCannedEmergencyBeacon(
        numericNodeId,
        category,
        95,
        (now & 0xffff)
      );
      setTimeout(() => {
        dispatcher.transmitRadioPacket(cannedWire, true);
      }, 250);

      // 3. Broadcast to public chat so everyone in range sees the SOS message in the chat feed
      chatMessageManager.sendBroadcastMessage(
        `🚨 [SOS ขอความช่วยเหลือ] ${catLabel} พิกัด (${currentLat.toFixed(4)}, ${currentLng.toFixed(4)})`
      );

      // 4. Standard TOG Packet for IP/Relay/LoRa bridges (45 bytes)
      try {
        const sosPacket = OneTapSosEngine.createSosBeacon({
          lat: currentLat,
          lng: currentLng,
          batteryLevel: 95,
          category,
          senderPubkeyHash
        });
        const wireBytes = PacketSerializer.serialize(sosPacket);
        setTimeout(() => {
          dispatcher.transmitRadioPacket(wireBytes, true);
        }, 500);
      } catch {}

      dispatcher.startSosStrobe();
      dispatcher.vibrateSosPattern();

      alert(`🚨 สัญญาณ SOS หมวด [${catLabel}] ถูกกระจายผ่านคลื่นวิทยุ BLE เรียบร้อยแล้ว! รัศมี 300ม. - 5กม.`);
    } catch (err: any) {
      alert(`⚠️ เกิดข้อผิดพลาดในการยิงวิทยุ: ${err.message}`);
    } finally {
      setTimeout(() => { isSosDispatching = false; }, 2000);
    }
  }

  function handlePanic() {
    handleTriggerSos(SosStatusCategory.GENERAL_EMERGENCY);
  }

  function toggleSurvivalMode() {
    if (powerProfileManager.getProfile() === PowerProfile.SURVIVAL) {
      powerProfileManager.setProfile(PowerProfile.AUTO);
    } else {
      powerProfileManager.setProfile(PowerProfile.SURVIVAL);
    }
  }

  let isInternetOnline = typeof navigator !== 'undefined' ? navigator.onLine : false;
  let incomingMsgTimeout: any = null;
  let cloudRelayInterval: any = null;
  let signalingInterval: any = null;
  let webRtcSignaling: WebRtcSignalingClient | null = null;
  let webRtcP2p: WebRtcP2pManager | null = null;

  function syncOnlinePresenceAndSignals() {
    if (!isInternetOnline || !webRtcSignaling || !webRtcP2p || !myProfile?.nodeId) return;
    const shortId = myProfile.nodeId.slice(0, 4).toUpperCase();
    webRtcSignaling.sendPresence(shortId).catch(() => {});
    webRtcP2p.pollAndHandleSignals().catch(() => {});
  }

  function updateOnlineState() {
    const nativeVal = NativeBridgeDispatcher.getInstance().isInternetConnected();
    if (nativeVal !== null) {
      isInternetOnline = nativeVal;
    } else if (typeof navigator !== 'undefined') {
      isInternetOnline = navigator.onLine;
    }
    if (isInternetOnline) {
      syncOnlinePresenceAndSignals();
      chatMessageManager.syncCloudRelay(true).catch(() => {});
    }
  }

  $: if ($incomingMessageAlertStore) {
    if (incomingMsgTimeout) clearTimeout(incomingMsgTimeout);
    incomingMsgTimeout = setTimeout(() => {
      incomingMessageAlertStore.set(null);
    }, 6000);
  }

  onMount(() => {
    i18n.init();
    myProfile = auth.getProfile();
    const numericNodeId = auth.getNumericShortNodeId();
    const myShortId = myProfile.nodeId.slice(0, 4).toUpperCase();

    chatMessageManager.setCloudRelayClient(new CloudRelayClient());
    webRtcSignaling = new WebRtcSignalingClient();
    webRtcP2p = new WebRtcP2pManager({
      localNodeId: myShortId,
      signaling: webRtcSignaling
    });
    chatMessageManager.setWebRtcP2pManager(webRtcP2p);

    updateOnlineState();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', updateOnlineState);
      window.addEventListener('offline', updateOnlineState);
    }
    signalingInterval = setInterval(() => {
      if (isInternetOnline) {
        syncOnlinePresenceAndSignals();
      }
    }, 15000);
    cloudRelayInterval = setInterval(() => {
      if (isInternetOnline) {
        chatMessageManager.syncCloudRelay(true).catch(() => {});
      }
    }, 60000);

    peerDiscoveryManager.startPresenceBroadcaster(numericNodeId);

    unsubscribeRadioSos = NativeBridgeDispatcher.getInstance().subscribeToPackets((event) => {
      handleIncomingSosRadio(event.bytes, event.rssi);
    });

    if (typeof window !== 'undefined' && (window as any).__onAppMounted) {
      (window as any).__onAppMounted();
    }
  });

  onDestroy(() => {
    if (incomingMsgTimeout) clearTimeout(incomingMsgTimeout);
    if (cloudRelayInterval) clearInterval(cloudRelayInterval);
    if (signalingInterval) clearInterval(signalingInterval);
    if (webRtcP2p) {
      webRtcP2p.closeAll();
      chatMessageManager.setWebRtcP2pManager(null);
      webRtcP2p = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', updateOnlineState);
      window.removeEventListener('offline', updateOnlineState);
    }
    peerDiscoveryManager.stopPresenceBroadcaster();
    if (unsubscribeRadioSos) {
      unsubscribeRadioSos();
      unsubscribeRadioSos = null;
    }
  });
</script>

<svelte:head>
  <title>OutGrid Mesh - Tactical Disaster Mesh UI</title>
  <meta name="description" content="Autonomous, Decentralized Spatial Mesh Communication Grid" />
</svelte:head>

<main class="app-root" class:ultra-survival={isUltraSurvival}>
  <HamburgerDrawer
    bind:isOpen={isDrawerOpen}
    {appVersion}
    {commitSha}
    on:openTab={(e) => {
      if (e.detail.tab === 'profile') {
        openProfile();
      } else {
        activeTab = e.detail.tab as any;
      }
      isDrawerOpen = false;
    }}
  />

  <!-- 1. App Header (Exact Match to Mockup) -->
  <header class="app-header">
    <div class="header-left">
      <button class="hamburger-btn" on:click={() => isDrawerOpen = true} aria-label={$translations.header_menu_open || 'เปิดเมนูหลัก'} title={$translations.header_menu_open || 'เปิดเมนูหลัก'}>
        <span class="hamburger-bar"></span>
        <span class="hamburger-bar"></span>
        <span class="hamburger-bar"></span>
      </button>
      <div class="logo">
        <div class="brand-logo-box">OG</div>
        <span class="pulse-indicator"></span>
        <h1>OutGrid Mesh</h1>
      </div>
    </div>
    <div class="header-right">
      <button
        type="button"
        class="header-node-badge"
        on:click={toggleProfile}
        title={$translations.profile_card_tooltip || 'แตะเพื่อดูรหัสเครื่องและแก้ไขโปรไฟล์ตัวตน'}
      >
        <span class="node-key-icon">🔑</span>
        <span class="node-id-text">#{(myProfile?.nodeId || '0000').slice(0, 4).toUpperCase()}</span>
      </button>
      <span>{versionLabel}</span>
    </div>
  </header>

  <!-- 2. Battery Exemption Alert Banner (Mockup Banner) -->
  {#if !isBatteryBannerDismissed}
    <div class="battery-exemption-banner">
      <div>
        <span>⚡ <b>{$translations.battery_banner_tip || 'แนะนำ:'}</b> {$translations.battery_banner_desc || 'ตั้งค่าเป็น'} <u>{$translations.battery_banner_unrestricted || 'ไม่จำกัดแบตเตอรี่ (Unrestricted)'}</u> {$translations.battery_banner_tail || 'เพื่อให้รับส่งข้อความกู้ภัยได้ตลอด 24/7'}</span>
      </div>
      <button class="btn-exemption" on:click={() => showBatteryModal = true}>{$translations.battery_banner_btn || 'ตั้งค่าระบบ'}</button>
    </div>
  {/if}

  <!-- Real-time Incoming SOS Alert Banner -->
  <IncomingSosBanner
    bind:this={incomingSosBannerRef}
    on:openRadar={(e) => openRadarForTarget(e.detail.target)}
  />

  <!-- Real-time Incoming Chat / Broadcast Alert Toast Banner -->
  {#if $incomingMessageAlertStore}
    <div class="incoming-msg-toast" class:broadcast={$incomingMessageAlertStore.isBroadcast}>
      <div class="msg-toast-icon">{$incomingMessageAlertStore.isBroadcast ? '📢' : '💬'}</div>
      <div class="msg-toast-body">
        <div class="msg-toast-header">
          <span class="msg-toast-sender">{$incomingMessageAlertStore.sender}</span>
          <span class="msg-toast-time">{$incomingMessageAlertStore.time}</span>
        </div>
        <div class="msg-toast-snippet">{$incomingMessageAlertStore.text}</div>
      </div>
      <div class="msg-toast-actions">
        {#if !$incomingMessageAlertStore.isBroadcast}
          <button
            class="btn-toast-view"
            on:click={() => {
              if ($incomingMessageAlertStore) {
                targetChatPeer = { peerId: $incomingMessageAlertStore.senderId, peerName: $incomingMessageAlertStore.sender };
                activeTab = 'chat';
                incomingMessageAlertStore.set(null);
              }
            }}
          >
            {$translations.toast_view_chat || '💬 เปิดดู'}
          </button>
        {:else}
          <button
            class="btn-toast-view"
            on:click={() => {
              activeTab = 'chat';
              incomingMessageAlertStore.set(null);
            }}
          >
            {$translations.toast_view_broadcast || '📢 ดูประกาศ'}
          </button>
        {/if}
        <button class="btn-toast-close" on:click={() => incomingMessageAlertStore.set(null)}>✕</button>
      </div>
    </div>
  {/if}

  <!-- 3. Unified Status & Emergency Quick Control Bar -->
  <NetworkStatusBar
    peerCounts={$peerCountsStore}
    on:panic={handlePanic}
    on:toggleSurvival={toggleSurvivalMode}
  />

  <!-- 4. Content Area -->
  <section class="content-area">
    <div class="card" class:card-map={activeTab === 'map'}>
      <!-- 🗺️ Tactical Map View -->
      {#if activeTab === 'map'}
        <SosMapView
          sosTargets={demoSosTargets}
          peerNodes={$discoveredPeersStore}
          myNodeId={myProfile?.nodeId || auth.getProfile().nodeId}
          isOnline={isInternetOnline}
          on:openRadar={(e) => openRadarForTarget(e.detail.target)}
          on:startDirectChat={(e) => {
            targetChatPeer = { peerId: e.detail.peerId, peerName: e.detail.peerName };
            activeTab = 'chat';
          }}
        />
      {:else if activeTab === 'sos'}
        <OneTapSos onTriggerSos={handleTriggerSos} isDispatching={isSosDispatching} on:viewBroadcast={() => activeTab = 'chat'} />
      {:else if activeTab === 'chat'}
        <MeshChatScreen
          targetContact={targetChatPeer}
          myNodeId={myProfile.nodeId}
          on:openFriendsScanner={() => activeTab = 'friends'}
        />
      {:else if activeTab === 'manual'}
        <HelpManualScreen />
      {:else if activeTab === 'feed'}
        <CrisisFeed feedItems={activeCrisisFeedItems} />
      {:else if activeTab === 'donation'}
        <DonationDashboard />
      {:else if activeTab === 'friends'}
        <div class="friends-card">
          <FriendsScreen on:startDirectChat={handleStartDirectChat} />
        </div>
      {:else if activeTab === 'profile'}
        <div class="profile-card">
          <AuthProfileScreen on:close={closeProfile} />
        </div>
      {/if}
    </div>
  </section>

  <!-- 5. Bottom Navigation Bar -->
  <BottomNavigationBar
    activeTab={activeTab === 'feed' ? 'chat' : (activeTab === 'donation' ? 'manual' : (activeTab === 'profile' ? ('' as any) : (activeTab as any)))}
    unreadCount={$unreadChatCountStore}
    on:tabChange={handleBottomTabChange}
  />

  <!-- Tactical Rescue Radar HUD Overlay -->
  {#if activeRadarTarget}
    <RescueRadarHud
      target={activeRadarTarget}
      on:close={() => activeRadarTarget = null}
    />
  {/if}

  <!-- Battery Exemption Modal -->
  {#if showBatteryModal}
    <div
      class="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={$translations.modal_battery_title || 'ปลดล็อกแบตเตอรี่'}
      tabindex="-1"
      on:click={() => showBatteryModal = false}
      on:keydown={(e) => e.key === 'Escape' && (showBatteryModal = false)}
    >
      <div
        class="modal-card"
        role="document"
        tabindex="0"
        on:click|stopPropagation
        on:keydown|stopPropagation
      >
        <div class="modal-header">
          <span style="color: #f59e0b; font-weight: 800;">{$translations.modal_battery_title || '⚡ ปลดล็อกแบตเตอรี่ (Unrestricted)'}</span>
          <button class="btn-close-modal" on:click={() => showBatteryModal = false}>✕</button>
        </div>
        <div class="modal-body-guide">
          <p style="margin-bottom: 8px;">{$translations.modal_battery_desc || 'เพื่อให้รับส่งสัญญาณกู้ภัยเบื้องหลัง 24/7 ได้ตลอดเวลา กรุณาตั้งค่าตามรุ่นมือถือ:'}</p>
          <div class="guide-box">
            <b>{$translations.modal_battery_samsung || '📱 Samsung: การตั้งค่า > แอป > OutGrid Mesh > แบตเตอรี่ > ไม่จำกัด'}</b>
          </div>
          <div class="guide-box">
            <b>{$translations.modal_battery_xiaomi || '📱 Xiaomi: การตั้งค่า > จัดการแอป > ประหยัดแบตเตอรี่ > ไม่มีข้อจำกัด'}</b>
          </div>
          <div class="guide-box">
            <b>{$translations.modal_battery_oppo || '📱 OPPO / Vivo / Realme: การตั้งค่า > การจัดการแอป > เริ่มต้นอัตโนมัติ > เปิด'}</b>
          </div>
          <div class="guide-box">
            <b>{$translations.modal_battery_huawei || '📱 Huawei: การตั้งค่า > แบตเตอรี่ > การเปิดใช้แอป > OutGrid Mesh > จัดการด้วยตนเอง'}</b>
          </div>
          <div class="guide-buttons">
            <button class="btn-guide-config" on:click={() => {
              const res = NativeBridgeDispatcher.getInstance().requestBatteryOptimizationExemption();
              if (!res) {
                alert($translations.modal_battery_alert_fallback || 'เปิดการตั้งค่าแอปในระบบ Android: การตั้งค่า > แอป > OutGrid Mesh > แบตเตอรี่ > ไม่จำกัด');
              }
            }}>
              {$translations.modal_battery_btn_open || '⚙️ เปิดหน้าต่างตั้งค่าระบบ Android ทันที'}
            </button>
            <button class="btn-guide-dismiss" on:click={() => { isBatteryBannerDismissed = true; showBatteryModal = false; }}>
              {$translations.modal_battery_btn_done || '✅ ฉันตั้งค่าเรียบร้อยแล้ว (ปิดแถบเตือนนี้)'}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}
</main>

<style>
  :global(*) {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  :global(html, body) {
    height: 100%;
    margin: 0;
    padding: 0;
    overflow: hidden;
  }
  :global(body) {
    background: #090d16;
    color: #f1f5f9;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    display: flex;
    justify-content: center;
    padding: 6px 8px;
    box-sizing: border-box;
  }
  .app-root {
    max-width: 900px;
    width: 100%;
    height: 100%;
    max-height: 100dvh;
    display: flex;
    flex-direction: column;
    position: relative;
    overflow: hidden;
  }

  /* App Header */
  .app-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid #1e293b;
    padding-bottom: 0.45rem;
    margin-bottom: 0.45rem;
    flex-shrink: 0;
  }
  .header-left {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .hamburger-btn {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 6px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    cursor: pointer;
  }
  .hamburger-bar {
    width: 18px;
    height: 2px;
    background: #38bdf8;
    border-radius: 2px;
  }
  .logo {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .brand-logo-box {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: linear-gradient(135deg, #0284c7, #0369a1);
    border: 1px solid #0284c7;
    box-shadow: 0 0 10px rgba(56, 189, 248, 0.3);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 900;
    font-size: 15px;
    color: #fff;
  }
  .logo h1 {
    margin: 0;
    font-size: 1.25rem;
    color: #38bdf8;
    font-weight: 800;
    letter-spacing: -0.5px;
  }
  .pulse-indicator {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #22c55e;
    box-shadow: 0 0 8px #22c55e;
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: #64748b;
  }
  .header-node-badge {
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.35);
    border-radius: 6px;
    padding: 3px 7px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #38bdf8;
    font-weight: 700;
    font-size: 0.72rem;
    cursor: pointer;
    transition: all 0.2s ease;
  }
  .header-node-badge:hover {
    background: rgba(56, 189, 248, 0.22);
    border-color: #38bdf8;
  }
  .node-key-icon {
    font-size: 0.75rem;
  }
  .node-id-text {
    font-family: monospace;
    letter-spacing: 0.5px;
  }

  /* Battery Exemption Guide Banner */
  .battery-exemption-banner {
    background: rgba(120, 53, 15, 0.35);
    border: 1px solid rgba(245, 158, 11, 0.4);
    border-radius: 0.5rem;
    padding: 0.35rem 0.65rem;
    margin-bottom: 0.4rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.72rem;
    color: #fef3c7;
    flex-shrink: 0;
  }
  .btn-exemption {
    background: #f59e0b;
    color: #0f172a;
    border: none;
    font-weight: 800;
    font-size: 0.7rem;
    padding: 3px 8px;
    border-radius: 4px;
    cursor: pointer;
  }

  /* Content Area */
  .content-area {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .card {
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 0.75rem;
    overflow: hidden;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .card-map {
    flex: 1;
    min-height: 0;
  }

  .friends-card, .profile-card {
    padding: 20px;
    overflow-y: auto;
  }

  /* Ultra Survival Mode (True AMOLED Black) */
  .app-root.ultra-survival {
    background: #000000;
  }
  .app-root.ultra-survival .card {
    background: #050505;
    border-color: #1e293b;
  }

  /* Modal */
  .modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    padding: 16px;
    backdrop-filter: blur(4px);
  }
  .modal-card {
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 12px;
    max-width: 440px;
    width: 100%;
    padding: 16px;
    color: #f1f5f9;
  }
  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid #1e293b;
    padding-bottom: 8px;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .btn-close-modal {
    background: transparent;
    border: none;
    color: #94a3b8;
    font-size: 16px;
    cursor: pointer;
  }
  .modal-body-guide {
    font-size: 11px;
    line-height: 1.6;
    color: #cbd5e1;
  }
  .guide-box {
    background: #1e293b;
    padding: 8px;
    border-radius: 6px;
    margin-bottom: 6px;
    border: 1px solid #334155;
  }
  .guide-buttons {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 10px;
  }
  .btn-guide-config {
    width: 100%;
    background: #f59e0b;
    color: #0f172a;
    border: none;
    padding: 8px;
    border-radius: 6px;
    font-weight: 800;
    font-size: 12px;
    cursor: pointer;
  }
  .btn-guide-dismiss {
    width: 100%;
    background: #059669;
    color: #fff;
    border: none;
    padding: 8px;
    border-radius: 6px;
    font-weight: 800;
    font-size: 12px;
    cursor: pointer;
  }

  /* Incoming Chat / Broadcast Toast Banner */
  .incoming-msg-toast {
    margin: 4px 8px;
    background: linear-gradient(135deg, #0f172a, #1e293b);
    border: 1.5px solid #0284c7;
    box-shadow: 0 4px 14px rgba(2, 132, 199, 0.35);
    border-radius: 8px;
    padding: 8px 10px;
    display: flex;
    align-items: center;
    gap: 8px;
    animation: slideDownToast 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    z-index: 999;
  }
  .incoming-msg-toast.broadcast {
    border-color: #f59e0b;
    box-shadow: 0 4px 14px rgba(245, 158, 11, 0.35);
  }
  @keyframes slideDownToast {
    from {
      opacity: 0;
      transform: translateY(-10px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  .msg-toast-icon {
    font-size: 20px;
    flex-shrink: 0;
  }
  .msg-toast-body {
    flex: 1;
    min-width: 0;
  }
  .msg-toast-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }
  .msg-toast-sender {
    font-size: 11px;
    font-weight: 800;
    color: #38bdf8;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .incoming-msg-toast.broadcast .msg-toast-sender {
    color: #fbbf24;
  }
  .msg-toast-time {
    font-size: 9px;
    color: #94a3b8;
    flex-shrink: 0;
  }
  .msg-toast-snippet {
    font-size: 11px;
    color: #f1f5f9;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .msg-toast-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .btn-toast-view {
    background: #0284c7;
    color: #fff;
    border: none;
    padding: 4px 8px;
    border-radius: 4px;
    font-size: 10px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }
  .incoming-msg-toast.broadcast .btn-toast-view {
    background: #d97706;
  }
  .btn-toast-close {
    background: transparent;
    border: none;
    color: #94a3b8;
    font-size: 12px;
    cursor: pointer;
    padding: 2px 4px;
  }
</style>
