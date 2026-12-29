package io.outgrid.mesh

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat

/**
 * 24/7 OutGrid Emergency Mesh Foreground Service
 * Maintains continuous background BLE scanning, duty cycling, AlarmManager idle-wakeups, and WakeLock
 * Creator & Lead Architect: Thabot <thabo47@gmail.com>
 * Protocol: TOG v1.1 Native Runtime & Sprint H Task H.3
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */
class OutGridMeshService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private val channelId = "outgrid_emergency_mesh_channel"
    private val notificationId = 1199
    private var alarmManager: AlarmManager? = null
    private var periodicWakeIntent: PendingIntent? = null
    private var isForegroundStarted = false
    private val blePlugin: OutGridBlePlugin by lazy { OutGridBlePlugin(applicationContext) }
    private var lastRelayTimestampMs: Long = 0L
    private val relayDedupCache = object : java.util.LinkedHashMap<String, Long>(200, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean {
            return size > 200
        }
    }

    private val servicePacketListener = { bytes: ByteArray, rssi: Int ->
        handleBackgroundPacket(bytes, rssi)
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        createNotificationChannel()
        acquireWakeLock()
        schedulePeriodicDozeWakeup()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!isBackgroundServiceEnabled(this)) {
            cancelPeriodicDozeWakeup()
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action != ACTION_PERIODIC_SCAN_WAKEUP || !isForegroundStarted) {
            val notification = buildOngoingNotification()
            startForeground(notificationId, notification)
            isForegroundStarted = true
        }

        // Initialize BLE Radio Engine according to active power profile
        BleRadioNativeDriver.initialize(applicationContext)
        BleRadioNativeDriver.addPacketListener(servicePacketListener)
        BleRadioNativeDriver.startScanning(lowLatency = false)

        schedulePeriodicDozeWakeup()
        return START_STICKY
    }

    override fun onDestroy() {
        super.onDestroy()
        instance = null
        isForegroundStarted = false
        cancelPeriodicDozeWakeup()
        BleRadioNativeDriver.removePacketListener(servicePacketListener)
        BleRadioNativeDriver.stopScanning()
        releaseWakeLock()
    }

    private fun handleBackgroundPacket(bytes: ByteArray, rssi: Int) {
        if (bytes.size < 5) return
        // 1. Standard or 21B Compact SOS Beacon (Magic 0x544F, packetType 0x01)
        if (bytes[0] == 0x54.toByte() && bytes[1] == 0x4F.toByte()) {
            val pType = bytes[2].toInt() and 0x1f
            if (pType == 0x01) { // SOS_BEACON
                triggerEmergencyNotification("🚨 ตรวจพบสัญญาณ SOS จากโหนดวิทยุใกล้เคียง (RSSI: ${rssi}dBm)")
            }
            relayBackgroundPacketIfEligible(bytes, pType)
            return
        }
        // 2. 10B Canned Emergency or 13B Ultra-Compact SOS (Manufacturer ID 0x544F stripped by OS)
        if (bytes.size == 10 || bytes.size == 13) {
            val pType = bytes[0].toInt() and 0x1f
            if (pType == 0x01) {
                triggerEmergencyNotification("🚨 ตรวจพบสัญญาณ SOS ฉุกเฉินจากโหนดวิทยุใกล้เคียง (RSSI: ${rssi}dBm)")
            }
        }
    }

    private fun relayBackgroundPacketIfEligible(bytes: ByteArray, packetType: Int) {
        // Only relay packets with Standard TOG / Compact SOS layout (Magic 2B + Ver/Type 1B + TTL 1B)
        if (bytes.size < 21) return
        val ttl = bytes[3].toInt() and 0xff
        if (ttl <= 1) return

        val profile = BleRadioNativeDriver.getPowerProfile()
        // In SURVIVAL/DEEP_HIBERNATION, relay ONLY critical SOS beacons
        if ((profile == "SURVIVAL" || profile == "DEEP_HIBERNATION") && packetType != 0x01) return

        val now = System.currentTimeMillis()
        if (now - lastRelayTimestampMs < 1500L) return // Rate limit: max 1 relay / 1.5s

        val dedupKey = java.util.Arrays.hashCode(bytes.copyOfRange(0, Math.min(bytes.size, 13))).toString()
        synchronized(relayDedupCache) {
            if (relayDedupCache.containsKey(dedupKey)) return
            relayDedupCache[dedupKey] = now
        }

        val relayed = bytes.copyOf()
        relayed[3] = ((ttl - 1) and 0xff).toByte()
        lastRelayTimestampMs = now
        try {
            blePlugin.transmitPacket(relayed, txPowerHigh = (packetType == 0x01))
        } catch (_: Exception) {}
    }

    private fun triggerEmergencyNotification(message: String) {
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val alertNotification = NotificationCompat.Builder(this, channelId)
            .setContentTitle("🚨 OutGrid SOS Alert!")
            .setContentText(message)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pendingIntent)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .build()
        notificationManager?.notify(9911, alertNotification)
    }

    private fun schedulePeriodicDozeWakeup() {
        if (!isBackgroundServiceEnabled(this)) return
        try {
            cancelPeriodicDozeWakeup()
            val intent = Intent(this, OutGridMeshService::class.java).apply {
                action = ACTION_PERIODIC_SCAN_WAKEUP
            }
            periodicWakeIntent = PendingIntent.getService(
                this,
                9921,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val intervalMs = resolveWakeupIntervalMs(BleRadioNativeDriver.getPowerProfile())
            val triggerAt = SystemClock.elapsedRealtime() + intervalMs
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (alarmManager?.canScheduleExactAlarms() == true) {
                    alarmManager?.setExactAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAt,
                        periodicWakeIntent!!
                    )
                } else {
                    alarmManager?.setAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAt,
                        periodicWakeIntent!!
                    )
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager?.setExactAndAllowWhileIdle(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    triggerAt,
                    periodicWakeIntent!!
                )
            } else {
                alarmManager?.setExact(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    triggerAt,
                    periodicWakeIntent!!
                )
            }
        } catch (_: Exception) {}
    }

    private fun cancelPeriodicDozeWakeup() {
        periodicWakeIntent?.let {
            alarmManager?.cancel(it)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock(durationMs: Long = 15000L) {
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "OutGridMesh:RadioDutyWakeLock"
        ).apply {
            acquire(durationMs) // 15-second energy-saving window
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) it.release()
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                "OutGrid Emergency Mesh Service",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "รักษาการเชื่อมต่อวงข่ายวิทยุกู้ภัยออฟไลน์ตลอด 24 ชม."
                setShowBadge(false)
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildOngoingNotification(peerCount: Int = 0): Notification {
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val statusText = if (peerCount > 0) {
            "🛡️ OutGrid Mesh Active • เฝ้าระวังคลื่นวิทยุกู้ภัย (เชื่อมต่อ $peerCount โหนด)"
        } else {
            "🛡️ OutGrid Mesh Active • เฝ้าระวังคลื่นวิทยุกู้ภัย 24 ชม."
        }

        return NotificationCompat.Builder(this, channelId)
            .setContentTitle("🚨 OutGrid Rescue Grid")
            .setContentText(statusText)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    fun updatePeerCount(count: Int) {
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        notificationManager?.notify(notificationId, buildOngoingNotification(count))
    }

    companion object {
        private const val PREFS_NAME = "outgrid_mesh_prefs"
        private const val KEY_BG_SERVICE_ENABLED = "outgrid_bg_service_enabled"
        const val ACTION_PERIODIC_SCAN_WAKEUP = "ACTION_PERIODIC_SCAN_WAKEUP"

        const val WAKEUP_INTERVAL_NORMAL_MS = 5 * 60 * 1000L   // 5 minutes
        const val WAKEUP_INTERVAL_ECO_MS = 10 * 60 * 1000L     // 10 minutes
        const val WAKEUP_INTERVAL_SURVIVAL_MS = 15 * 60 * 1000L // 15 minutes

        var instance: OutGridMeshService? = null
            private set

        fun resolveWakeupIntervalMs(profile: String): Long {
            return when (profile.uppercase()) {
                "ECO" -> WAKEUP_INTERVAL_ECO_MS
                "SURVIVAL", "DEEP_HIBERNATION" -> WAKEUP_INTERVAL_SURVIVAL_MS
                else -> WAKEUP_INTERVAL_NORMAL_MS
            }
        }

        fun isBackgroundServiceEnabled(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getBoolean(KEY_BG_SERVICE_ENABLED, true)
        }

        fun setBackgroundServiceEnabled(context: Context, enabled: Boolean) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putBoolean(KEY_BG_SERVICE_ENABLED, enabled).apply()
        }
    }
}
