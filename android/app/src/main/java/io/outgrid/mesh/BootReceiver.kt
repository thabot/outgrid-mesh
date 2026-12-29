package io.outgrid.mesh

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Boot Receiver for Auto-Starting 24/7 OutGrid Rescue Service on Device Boot
 * Creator & Lead Architect: Thabot <thabo47@gmail.com>
 * Protocol: TOG v1.1
 * License: AGPL-3.0 + Commercial Rights Reserved to Thabot
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (Intent.ACTION_BOOT_COMPLETED == action ||
            "android.intent.action.QUICKBOOT_POWERON" == action ||
            "com.htc.intent.action.QUICKBOOT_POWERON" == action) {

            if (!OutGridMeshService.isBackgroundServiceEnabled(context)) {
                Log.i("OutGridBoot", "24/7 background service disabled by user preference; skipping auto-start.")
                return
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val hasScan = ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
                val hasConnect = ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
                if (!hasScan || !hasConnect) {
                    Log.w("OutGridBoot", "Missing BLUETOOTH_SCAN or BLUETOOTH_CONNECT permission; skipping connectedDevice FGS start.")
                    return
                }
            }

            try {
                val serviceIntent = Intent(context, OutGridMeshService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(serviceIntent)
                } else {
                    context.startService(serviceIntent)
                }
            } catch (e: Exception) {
                Log.w("OutGridBoot", "Unable to start OutGridMeshService on boot: ${e.message}")
            }
        }
    }
}
