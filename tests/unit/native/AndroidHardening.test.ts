/**
 * Android 12-16 Compliance, Security & Round 1 Bug-Fix Verification Tests
 * Verifies Phase 5, Phase 11, and Phase 11.7 hardening across Kotlin, Manifest, and TS Core
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { PacketSerializer } from '../../../src/core/protocol/PacketSerializer';
import { TOG_MAGIC, TOGPacketType, TOGPriority } from '../../../src/core/protocol/TOGPacket';
import { H3GridEngine } from '../../../src/core/spatial/H3GridEngine';
import { PeerDiscoveryStoreManager } from '../../../src/core/state/PeerDiscoveryStore';
import { ChatMessageManager } from '../../../src/core/state/ChatMessageStore';
import { AuthManager } from '../../../src/core/auth/AuthManager';

describe('Phase 11: Android 12-16 Compliance & Security Hardening', () => {
  it('OutGridMeshService.kt should check canScheduleExactAlarms() and fall back to setAndAllowWhileIdle()', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/OutGridMeshService.kt'),
      'utf-8'
    );
    expect(content).toContain('canScheduleExactAlarms()');
    expect(content).toContain('setAndAllowWhileIdle(');
  });

  it('BootReceiver.kt should guard BLUETOOTH_SCAN/BLUETOOTH_CONNECT and wrap startForegroundService in try/catch', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/BootReceiver.kt'),
      'utf-8'
    );
    expect(content).toContain('BLUETOOTH_SCAN');
    expect(content).toContain('BLUETOOTH_CONNECT');
    expect(content).toContain('try {');
    expect(content).toContain('catch (e: Exception)');
  });

  it('BleRadioNativeDriver.kt should listen for BluetoothAdapter.ACTION_STATE_CHANGED', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/BleRadioNativeDriver.kt'),
      'utf-8'
    );
    expect(content).toContain('ACTION_STATE_CHANGED');
    expect(content).toContain('STATE_ON');
    expect(content).toContain('STATE_OFF');
  });

  it('MainActivity.kt should restrict WebView debugging to BuildConfig.DEBUG and Gradle should enable buildConfig', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/MainActivity.kt'),
      'utf-8'
    );
    expect(content).toContain('WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)');
    expect(content).not.toContain('WebView.setWebContentsDebuggingEnabled(true)');

    const gradleContent = fs.readFileSync(
      path.resolve('android/app/build.gradle'),
      'utf-8'
    );
    expect(gradleContent).toContain('buildConfig true');
  });

  it('AndroidManifest.xml should disable cloud backup and declare RECORD_AUDIO', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/AndroidManifest.xml'),
      'utf-8'
    );
    expect(content).toContain('android:allowBackup="false"');
    expect(content).toContain('android.permission.RECORD_AUDIO');
  });

  it('LocalHotspotSideloadService.kt should enable reuseAddress and resolve real IP via NetworkInterface', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/LocalHotspotSideloadService.kt'),
      'utf-8'
    );
    expect(content).toContain('reuseAddress = true');
    expect(content).toContain('NetworkInterface');
    expect(content).toContain('resolveLocalHotspotIp');
  });

  it('OutGridAndroidBridge.kt should release ToneGenerator safely via AtomicBoolean and finally', () => {
    const content = fs.readFileSync(
      path.resolve('android/app/src/main/java/io/outgrid/mesh/OutGridAndroidBridge.kt'),
      'utf-8'
    );
    expect(content).toContain('AtomicBoolean');
    expect(content).toContain('finally {');
    expect(content).toContain('tg?.release()');
  });
});

describe('Phase 11.7 & Phase 5: Protocol Bounds, Echo Suppression, H3 Reconstruction & Truthful UI', () => {
  it('PacketSerializer.deserialize() should throw when payloadLength exceeds buffer length', () => {
    const payload = new TextEncoder().encode('hello');
    const valid = PacketSerializer.serialize({
      header: {
        magic: TOG_MAGIC,
        version: 1,
        packetType: TOGPacketType.DIRECT_CHAT,
        ttlHops: 4,
        priority: TOGPriority.NORMAL,
        flags: 0,
        reserved: 0
      },
      messageId: 123456n,
      senderPubkeyHash: new Uint8Array(8),
      recipientHash: new Uint8Array(8),
      targetH3Index: 0n,
      payloadLength: payload.length,
      payload
    });

    // Exact boundary succeeds
    const parsed = PacketSerializer.deserialize(valid);
    expect(parsed.payloadLength).toBe(5);

    // Truncated packet must throw
    const truncated = valid.slice(0, valid.length - 1);
    expect(() => PacketSerializer.deserialize(truncated)).toThrow('Packet payload truncated');
  });

  it('PeerDiscoveryStore should reconstruct 32-bit truncated H3 Res 9 coordinate near user location', () => {
    const manager = new PeerDiscoveryStoreManager();
    const userLat = 13.7563;
    const userLng = 100.5018;
    manager.setUserLocation(userLat, userLng);

    // Slightly offset real peer coordinate (~200m away)
    const peerLat = 13.7580;
    const peerLng = 100.5030;
    const peerH3 = H3GridEngine.coordToH3(peerLat, peerLng, 9);
    const truncated32 = Number(peerH3 & 0xffffffffn);

    const chirpWire = PacketSerializer.serializePresenceChirp({
      hopCount: 1,
      ourShortNodeId: 0xbeef,
      batteryLevel: 4,
      isCharging: false,
      statusFlags: 0,
      ourH3Index: truncated32,
      radioCapabilities: 0x0a,
      neighbors: []
    });

    manager.processIncomingPacket(chirpWire, -65);

    let found: any = null;
    manager.getStore().subscribe((m) => { found = m.get('#BEEF'); })();
    expect(found).toBeDefined();
    expect(Math.abs(found.lat - peerLat)).toBeLessThan(0.005);
    expect(Math.abs(found.lng - peerLng)).toBeLessThan(0.005);
  });

  it('ChatMessageStore should encode senderPubkeyHash matching profile.nodeId and suppress self-echo on >14B Thai messages', () => {
    const auth = new AuthManager();
    const profile = auth.getProfile();
    const myShortHex = profile.nodeId.slice(0, 4).toUpperCase();

    const chat = new ChatMessageManager();
    let initialCount = 0;
    chat.getDirectMessagesStore().subscribe((m) => { initialCount = m.length; })();

    const selfSenderBytes = new Uint8Array(8);
    const padded = profile.nodeId.padEnd(16, '0').slice(0, 16);
    for (let i = 0; i < 8; i++) {
      selfSenderBytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    }

    const thaiText = 'สบายดีไหมครับ กำลังทดสอบระบบ';
    const wire = PacketSerializer.serialize({
      header: {
        magic: TOG_MAGIC,
        version: 1,
        packetType: TOGPacketType.DIRECT_CHAT,
        ttlHops: 4,
        priority: TOGPriority.NORMAL,
        flags: 0,
        reserved: 0
      },
      messageId: BigInt(Date.now() + 99),
      senderPubkeyHash: selfSenderBytes,
      recipientHash: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      targetH3Index: 0n,
      payloadLength: new TextEncoder().encode(thaiText).length,
      payload: new TextEncoder().encode(thaiText)
    });

    chat.handleIncomingRadioPacket(wire, -60);

    let afterCount = 0;
    chat.getDirectMessagesStore().subscribe((m) => { afterCount = m.length; })();
    expect(afterCount).toBe(initialCount);

    // Outgoing message should not claim E2EE lock when unencrypted
    expect(chat.sendDirectMessage(`#${myShortHex}`, 'test plain')).toBe(true);
    let msgs: any[] = [];
    chat.getDirectMessagesStore().subscribe((m) => { msgs = m; })();
    const last = msgs[msgs.length - 1];
    expect(last.hops).not.toContain('🔒');
  });

  it('+page.svelte should mark unverified radio SOS as isVerified: false and use nodeId for echo check', () => {
    const content = fs.readFileSync(path.resolve('src/routes/+page.svelte'), 'utf-8');
    expect(content).toContain('isVerified: false');
    expect(content).not.toContain('Array.from(myProfile.keyPair.publicKey).map(b => b.toString(16).padStart(2, \'0\')).join(\'\').slice(0, 4).toUpperCase()');
  });

  it('MeshChatScreen.svelte should not hardcode fake E2EE or 100% delivery claims', () => {
    const content = fs.readFileSync(path.resolve('src/ui/components/MeshChatScreen.svelte'), 'utf-8');
    expect(content).not.toContain('BLE Coded PHY (E2EE 🔒)');
    expect(content).not.toContain('100% ส่งสำเร็จ 🔒');
  });

  it('MainActivity, Hotspot server, Cloud Relay worker, and ChatMessageStore should enforce security hardening', () => {
    const mainContent = fs.readFileSync(path.resolve('android/app/src/main/java/io/outgrid/mesh/MainActivity.kt'), 'utf-8');
    expect(mainContent).toContain('settings.allowFileAccess = false');
    expect(mainContent).toContain('override fun shouldOverrideUrlLoading(');
    expect(mainContent).toContain('request?.origin?.host == "appassets.androidplatform.net"');

    const hotspotContent = fs.readFileSync(path.resolve('android/app/src/main/java/io/outgrid/mesh/LocalHotspotSideloadService.kt'), 'utf-8');
    expect(hotspotContent).toContain('Semaphore(4)');
    expect(hotspotContent).toContain('soTimeout = 10000');

    const workerContent = fs.readFileSync(path.resolve('workers/cloud-relay/src/index.ts'), 'utf-8');
    expect(workerContent).toContain('MAX_PAYLOAD_BYTES = 16384');
    expect(workerContent).toContain('checkRateLimit');
    expect(workerContent).toContain('X-Delete-Token');
    expect(workerContent).toContain('timingSafeEqual');

    const chatContent = fs.readFileSync(path.resolve('src/core/state/ChatMessageStore.ts'), 'utf-8');
    expect(chatContent).toContain('DEDUP_WINDOW_MS = 5 * 60 * 1000');
    expect(chatContent).toContain('if (!isEncrypted && !isSos)');
  });
});
