package expo.modules.t3backgroundsync

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3BackgroundSyncModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3BackgroundSync")

    /** Saved, so the service also knows after a reboot. */
    Function("setEnabled") { enabled: Boolean ->
      val context = appContext.reactContext ?: return@Function
      if (enabled) BackgroundSyncService.enable(context) else BackgroundSyncService.disable(context)
    }

    Function("isRunning") { BackgroundSyncService.running != null }

    /** Lets JavaScript timers run in the background for this long, with the CPU awake. */
    Function("pulse") { durationMs: Double ->
      BackgroundSyncService.running?.pulse(durationMs.toLong(), keepAwake = true)
      Unit
    }

    Function("isBatteryUnrestricted") {
      val context = appContext.reactContext ?: return@Function true
      context.getSystemService(PowerManager::class.java)
        .isIgnoringBatteryOptimizations(context.packageName)
    }

    /** Opens Android's dialog that lifts battery limits for this app. */
    Function("requestUnrestrictedBattery") {
      val activity = appContext.currentActivity
      if (activity != null) {
        @SuppressLint("BatteryLife")
        val intent = Intent(
          Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
          Uri.parse("package:${activity.packageName}")
        )
        runCatching { activity.startActivity(intent) }
      }
      Unit
    }
  }
}
