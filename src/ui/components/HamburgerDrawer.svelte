<script lang="ts">
  /**
   * Hamburger Drawer Menu Component (Sprint D Task D.2)
   * Top-Left ☰ Menu providing access to Survival Manual, Offline APK Share, Beacon Controls, Community Fund & System Info
   * Creator & Lead Architect: Thabot <thabo47@gmail.com>
   * Protocol: TOG v1.1
   * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
   */
  import { createEventDispatcher } from 'svelte';
  import { base } from '$app/paths';
  import HelpManualScreen from './HelpManualScreen.svelte';
  import DonationDashboard from './DonationDashboard.svelte';
  import BeaconControlsBar from './BeaconControlsBar.svelte';
  import ApkShareScreen from './ApkShareScreen.svelte';
  import AcousticBeaconPanel from './AcousticBeaconPanel.svelte';
  import { i18n, SUPPORTED_LOCALES, type SupportedLocale } from '../../core/i18n/I18nStore';
  import { AuthManager } from '../../core/auth/AuthManager';
  import { NativeBridgeDispatcher } from '../../core/native/NativeBridgeDispatcher';

  export let isOpen = false;
  export let appVersion = '1.1.0';
  export let commitSha = 'local';

  let authManager: AuthManager;
  let userProfile: any = { nodeId: '0000', displayName: 'Guest User' };
  try {
    authManager = new AuthManager();
    userProfile = authManager.getProfile();
  } catch {}

  let isBgServiceEnabled = true;

  function loadBgServiceSetting() {
    try {
      isBgServiceEnabled = NativeBridgeDispatcher.getInstance().isBackgroundServiceEnabled();
    } catch {
      isBgServiceEnabled = true;
    }
  }

  function toggleBackgroundService() {
    const next = !isBgServiceEnabled;
    isBgServiceEnabled = next;
    try {
      NativeBridgeDispatcher.getInstance().setBackgroundServiceEnabled(next);
    } catch {}
  }

  $: if (isOpen) {
    try {
      if (authManager) userProfile = authManager.getProfile();
    } catch {}
    loadBgServiceSetting();
  }

  const currentLocaleStore = i18n.locale;
  const translations = i18n.translations;

  function handleLanguageChange(e: Event) {
    const target = e.target as HTMLSelectElement;
    if (target) {
      i18n.setLocale(target.value as SupportedLocale);
    }
  }

  type DrawerSection = 'menu' | 'manual' | 'share_apk' | 'beacon' | 'fund' | 'system';
  let currentSection: DrawerSection = 'menu';

  const dispatch = createEventDispatcher<{
    close: void;
    openTab: { tab: string };
  }>();

  function closeDrawer() {
    isOpen = false;
    currentSection = 'menu';
    dispatch('close');
  }

  function handleShareApk() {
    if (typeof window !== 'undefined' && (window as any).AndroidBridge?.shareApkFile) {
      (window as any).AndroidBridge.shareApkFile();
    } else {
      alert('📲 โหมดแชร์ APK ออฟไลน์: รันบนอุปกรณ์ Android เพื่อส่งไฟล์ base.apk ตรงผ่าน Bluetooth / Quick Share หรือสร้าง Local Hotspot');
    }
  }
</script>

{#if isOpen}
  <div
    class="drawer-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={$translations.header_menu_open || 'เมนูหลักและการตั้งค่า'}
    tabindex="-1"
    on:click={closeDrawer}
    on:keydown={(e) => e.key === 'Escape' && closeDrawer()}
  >
    <div
      class="drawer-pane"
      role="document"
      tabindex="0"
      on:click|stopPropagation
      on:keydown|stopPropagation
    >
      <div class="drawer-header">
        <div class="drawer-brand">
          <img src="{base}/logo.png" alt="OutGrid Logo" class="brand-img" />
          <div>
            <h3>OutGrid Mesh</h3>
            <span class="version-tag">TOG v{appVersion} ({commitSha})</span>
          </div>
        </div>
        <button class="btn-close" on:click={closeDrawer} aria-label={$translations.btn_close || 'ปิดเมนู'}>✕</button>
      </div>

      <!-- Logged-in User / Device Identity Card -->
      <button
        type="button"
        class="drawer-profile-card"
        on:click={() => { dispatch('openTab', { tab: 'profile' }); closeDrawer(); }}
        title={$translations.profile_card_tooltip || 'แตะเพื่อดูรหัสเครื่องและแก้ไขโปรไฟล์ตัวตน'}
      >
        <div class="drawer-profile-avatar">👤</div>
        <div class="drawer-profile-info">
          <div class="drawer-profile-name">{userProfile.displayName || `Guest-${(userProfile.nodeId || '0000').slice(0, 4).toUpperCase()}`}</div>
          <div class="drawer-profile-node">🔑 {$translations.node_id_label || 'รหัสเครื่อง (Node ID)'}: <span class="node-highlight">#{(userProfile.nodeId || '0000').slice(0, 4).toUpperCase()}</span></div>
        </div>
        <span class="drawer-profile-arrow">➔</span>
      </button>

      {#if currentSection !== 'menu'}
        <div class="sub-nav-bar">
          <button class="back-btn" on:click={() => currentSection = 'menu'}>
            ← {$translations.menu_back_main || 'กลับสู่เมนูหลัก'}
          </button>
        </div>
      {/if}

      <div class="drawer-body">
        {#if currentSection === 'menu'}
          <div class="drawer-lang-card">
            <div class="drawer-lang-label">
              <span class="lang-globe">🌐</span>
              <strong>{$translations.lang_select_title || 'ภาษา / Language'}</strong>
            </div>
            <select class="drawer-lang-select" value={$currentLocaleStore} on:change={handleLanguageChange} aria-label={$translations.lang_select_title || 'เลือกภาษา'}>
              {#each SUPPORTED_LOCALES as loc}
                <option value={loc.code} selected={loc.code === $currentLocaleStore}>{loc.flag} {loc.name}</option>
              {/each}
            </select>
          </div>

          <nav class="drawer-menu-list">
            <button class="menu-entry" on:click={() => currentSection = 'manual'}>
              <span class="menu-icon">📖</span>
              <div class="menu-info">
                <strong>{$translations.menu_survival_manual || 'คู่มือเอาชีวิตรอด (10 ภาษา)'}</strong>
                <small>{$translations.menu_survival_manual_desc || 'Field Survival Manual & First Aid Guide'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => currentSection = 'share_apk'}>
              <span class="menu-icon">📲</span>
              <div class="menu-info">
                <strong>{$translations.menu_share_apk || 'แชร์ APK ออฟไลน์ (Sideload)'}</strong>
                <small>{$translations.menu_share_apk_desc || 'Quick Share, Bluetooth & Hotspot QR'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => currentSection = 'beacon'}>
              <span class="menu-icon">🔦</span>
              <div class="menu-info">
                <strong>{$translations.menu_beacon || 'แผงไฟฉาย & หวูดไซเรนฉุกเฉิน'}</strong>
                <small>{$translations.menu_beacon_desc || 'Morse SOS Flashlight & 85dB Acoustic Siren'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => currentSection = 'fund'}>
              <span class="menu-icon">🤝</span>
              <div class="menu-info">
                <strong>{$translations.menu_fund || 'กองทุนสนับสนุนชุมชน (Community Fund)'}</strong>
                <small>{$translations.menu_fund_desc || 'บัญชีโปร่งใส 100% ตรวจสอบได้แบบ Open Ledger'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => { dispatch('openTab', { tab: 'feed' }); closeDrawer(); }}>
              <span class="menu-icon">📢</span>
              <div class="menu-info">
                <strong>{$translations.menu_feed || 'ศูนย์ประกาศเตือนภัยพิบัติ (Crisis Feed)'}</strong>
                <small>{$translations.menu_feed_desc || 'Verified Offline Emergency Alerts & Broadcasts'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => { dispatch('openTab', { tab: 'friends' }); closeDrawer(); }}>
              <span class="menu-icon">👥</span>
              <div class="menu-info">
                <strong>{$translations.menu_friends || 'รายชื่อเพื่อน & จับคู่ QR Code'}</strong>
                <small>{$translations.menu_friends_desc || 'Two-Way QR Handshake & Nearby Radio Nodes'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => { dispatch('openTab', { tab: 'profile' }); closeDrawer(); }}>
              <span class="menu-icon">👤</span>
              <div class="menu-info">
                <strong>{$translations.menu_profile || 'โปรไฟล์ตัวตน & สำรองข้อมูล (Identity)'}</strong>
                <small>{$translations.menu_profile_desc || 'Self-Sovereign Node ID & Zero-Knowledge Backup'}</small>
              </div>
            </button>

            <button class="menu-entry" on:click={() => currentSection = 'system'}>
              <span class="menu-icon">⚙️</span>
              <div class="menu-info">
                <strong>{$translations.menu_system || 'ข้อมูลระบบ & สิทธิ์ฮาร์ดแวร์'}</strong>
                <small>{$translations.menu_system_desc || 'System Diagnostic & Radio Drivers'}</small>
              </div>
            </button>
          </nav>
        {:else if currentSection === 'manual'}
          <div class="sub-content">
            <HelpManualScreen />
          </div>
        {:else if currentSection === 'share_apk'}
          <div class="sub-content">
            <ApkShareScreen />
          </div>
        {:else if currentSection === 'beacon'}
          <div class="sub-content">
            <BeaconControlsBar />
            <div style="margin-top: 14px;">
              <AcousticBeaconPanel />
            </div>
          </div>
        {:else if currentSection === 'fund'}
          <div class="sub-content">
            <DonationDashboard />
          </div>
        {:else if currentSection === 'system'}
          <div class="sub-content system-diag">
            <h4>⚙️ {$translations.system_diag_title || 'ข้อมูลระบบ & การเชื่อมต่อ'}</h4>
            <div class="service-toggle-card">
              <div class="service-toggle-info">
                <strong>🛡️ บริการเฝ้าระวังเบื้องหลัง 24 ชม. (24/7 Service)</strong>
                <small>
                  {#if isBgServiceEnabled}
                    เปิดอยู่: คอยรับแจ้งเตือน SOS แม้ปิดหน้าจอหรือสลับแอป
                  {:else}
                    ปิดอยู่: ประหยัดแบตเตอรี่สูงสุด สแกน BLE เฉพาะตอนเปิดแอป
                  {/if}
                </small>
              </div>
              <input
                type="checkbox"
                role="switch"
                class="service-toggle-input"
                checked={isBgServiceEnabled}
                on:change={toggleBackgroundService}
                aria-label="เปิดหรือปิดบริการเฝ้าระวังเบื้องหลัง 24 ชม."
              />
            </div>
            <ul class="diag-list">
              <li><strong>Protocol:</strong> Thabot OutGrid Protocol (TOG v1.1)</li>
              <li><strong>PHY Driver:</strong> BLE Legacy 1M (Broad Compatibility) / Coded PHY Auto</li>
              <li><strong>Service:</strong> {isBgServiceEnabled ? '24/7 Foreground Radio Service (เปิด)' : 'Foreground Only (ประหยัดแบตเตอรี่)'}</li>
              <li><strong>Local Basemap:</strong> World Vector Basemap L2 (~5.4 MB Offline)</li>
              <li><strong>Creator:</strong> Thabot (&lt;thabo47@gmail.com&gt;)</li>
            </ul>
          </div>
        {/if}
      </div>

      <div class="drawer-footer">
        <p class="copyright">OutGrid Mesh • AGPL-3.0 Non-Profit Public Good</p>
      </div>
    </div>
  </div>
{/if}

<style>
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.75);
    z-index: 100;
    backdrop-filter: blur(4px);
    display: flex;
  }

  .drawer-pane {
    width: 85%;
    max-width: 360px;
    height: 100%;
    background: #090f1d;
    border-right: 1px solid #1e293b;
    display: flex;
    flex-direction: column;
    box-shadow: 4px 0 24px rgba(0, 0, 0, 0.6);
    animation: slide-in 0.25s ease-out;
  }

  @keyframes slide-in {
    from { transform: translateX(-100%); }
    to { transform: translateX(0); }
  }

  .drawer-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 16px;
    border-bottom: 1px solid #1e293b;
    background: #0c1427;
  }

  .drawer-brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .brand-img {
    width: 38px;
    height: 38px;
    border-radius: 8px;
    border: 1px solid #0284c7;
  }

  .drawer-brand h3 {
    margin: 0;
    font-size: 1.05rem;
    color: #38bdf8;
  }

  .version-tag {
    font-size: 0.68rem;
    color: #94a3b8;
  }

  .btn-close {
    background: none;
    border: none;
    color: #94a3b8;
    font-size: 1.3rem;
    cursor: pointer;
  }

  .sub-nav-bar {
    padding: 8px 16px;
    background: #0f172a;
    border-bottom: 1px solid #1e293b;
  }

  .back-btn {
    background: none;
    border: none;
    color: #38bdf8;
    font-size: 0.85rem;
    cursor: pointer;
    font-weight: 600;
  }

  .drawer-body {
    flex: 1;
    overflow-y: auto;
    padding: 16px;
  }

  .drawer-lang-card {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 8px;
    padding: 10px 14px;
    margin-bottom: 16px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
  }

  .drawer-lang-label {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.9rem;
    color: #f1f5f9;
  }

  .lang-globe {
    font-size: 1.1rem;
  }

  .drawer-lang-select {
    background: #0f172a;
    border: 1px solid #38bdf8;
    color: #38bdf8;
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    outline: none;
  }

  .drawer-menu-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .menu-entry {
    display: flex;
    align-items: center;
    gap: 12px;
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 12px;
    text-align: left;
    color: #f1f5f9;
    cursor: pointer;
    transition: all 0.2s;
  }

  .menu-entry:hover {
    background: #1e293b;
    border-color: #38bdf8;
  }

  .menu-icon {
    font-size: 1.5rem;
  }

  .menu-info {
    display: flex;
    flex-direction: column;
  }

  .menu-info strong {
    font-size: 0.88rem;
    color: #e2e8f0;
  }

  .menu-info small {
    font-size: 0.72rem;
    color: #94a3b8;
    margin-top: 2px;
  }

  .sub-content {
    color: #cbd5e1;
    font-size: 0.88rem;
  }

  .share-apk-view h4, .system-diag h4 {
    margin-top: 0;
    color: #38bdf8;
  }

  .btn-primary {
    width: 100%;
    background: #0284c7;
    color: #ffffff;
    border: none;
    border-radius: 8px;
    padding: 10px;
    font-weight: 700;
    font-size: 0.88rem;
    cursor: pointer;
    margin: 12px 0;
  }

  .apk-info-box {
    background: #1e293b;
    border-radius: 6px;
    padding: 10px;
    font-size: 0.78rem;
    color: #94a3b8;
  }

  .diag-list {
    list-style: none;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 0.82rem;
  }

  .drawer-profile-card {
    display: flex;
    align-items: center;
    gap: 12px;
    background: linear-gradient(135deg, rgba(14, 165, 233, 0.15), rgba(59, 130, 246, 0.08));
    border: 1px solid rgba(56, 189, 248, 0.35);
    border-radius: 12px;
    padding: 12px 14px;
    margin: 12px 16px 4px 16px;
    cursor: pointer;
    text-align: left;
    transition: all 0.2s ease;
    width: calc(100% - 32px);
  }
  .drawer-profile-card:hover {
    background: linear-gradient(135deg, rgba(14, 165, 233, 0.25), rgba(59, 130, 246, 0.15));
    border-color: #38bdf8;
  }
  .drawer-profile-avatar {
    font-size: 1.5rem;
    background: rgba(56, 189, 248, 0.2);
    width: 38px;
    height: 38px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgba(56, 189, 248, 0.4);
    flex-shrink: 0;
  }
  .drawer-profile-info {
    flex: 1;
    min-width: 0;
  }
  .drawer-profile-name {
    font-weight: 700;
    font-size: 0.92rem;
    color: #f8fafc;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .drawer-profile-node {
    font-size: 0.78rem;
    color: #94a3b8;
    margin-top: 2px;
  }
  .node-highlight {
    color: #38bdf8;
    font-weight: 800;
    font-family: monospace;
    letter-spacing: 0.5px;
  }
  .drawer-profile-arrow {
    color: #38bdf8;
    font-size: 0.95rem;
    font-weight: bold;
  }

  .service-toggle-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px;
    margin-bottom: 12px;
    border-radius: 10px;
    background: #0f172a;
    border: 1px solid #334155;
  }

  .service-toggle-info {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .service-toggle-info strong {
    font-size: 0.85rem;
    color: #f8fafc;
  }

  .service-toggle-info small {
    font-size: 0.74rem;
    color: #94a3b8;
    line-height: 1.35;
  }

  .service-toggle-input {
    width: 22px;
    height: 22px;
    accent-color: #38bdf8;
    flex-shrink: 0;
    cursor: pointer;
  }

  .drawer-footer {
    padding: 10px 16px;
    border-top: 1px solid #1e293b;
    background: #0c1427;
    text-align: center;
  }

  .copyright {
    font-size: 0.68rem;
    color: #64748b;
    margin: 0;
  }
</style>