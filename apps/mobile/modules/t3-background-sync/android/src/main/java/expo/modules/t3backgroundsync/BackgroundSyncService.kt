package expo.modules.t3backgroundsync

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext

/**
 * Keeps this process, and so the app's server connections, alive while the app is off screen.
 *
 * React Native also stops JavaScript timers off screen. Socket messages still arrive, but pings,
 * reconnects and debounced saves wait on timers, so short headless tasks ("pulses") let due timers
 * run. A task for the whole time would instead wake the app on every display frame.
 */
class BackgroundSyncService : Service() {
  private val main = Handler(Looper.getMainLooper())
  private val wakeLock by lazy {
    getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3code:background-sync")
      .apply { setReferenceCounted(false) }
  }
  private var pulseEndsAt = 0L

  // Counts uptime, so a sleeping CPU is not woken for it.
  private val tick = object : Runnable {
    override fun run() {
      if (!onScreen()) pulse(TICK_PULSE_MS, keepAwake = false)
      main.postDelayed(this, TICK_INTERVAL_MS)
    }
  }

  // A connection can die without a packet to wake the CPU, so look now and then even in Doze.
  private val alarmReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (!onScreen()) pulse(CHECK_PULSE_MS, keepAwake = true)
      scheduleAlarm()
    }
  }

  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) = check()

    override fun onLost(network: Network) = check()

    private fun check() {
      main.post { if (!onScreen()) pulse(CHECK_PULSE_MS, keepAwake = true) }
    }
  }

  private val reactStarted = object : ReactInstanceEventListener {
    override fun onReactContextInitialized(context: ReactContext) {
      main.post { if (!onScreen()) pulse(CHECK_PULSE_MS, keepAwake = true) }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = this
    ContextCompat.registerReceiver(
      this,
      alarmReceiver,
      IntentFilter(ACTION_ALARM),
      ContextCompat.RECEIVER_NOT_EXPORTED
    )
    runCatching {
      getSystemService(ConnectivityManager::class.java)
        .registerDefaultNetworkCallback(networkCallback)
    }
    main.postDelayed(tick, TICK_INTERVAL_MS)
    scheduleAlarm()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    } catch (error: RuntimeException) {
      // Android refuses some restarts from the background; opening the app starts it again.
      Log.w(TAG, "Could not start background sync", error)
      stopSelf()
      return START_NOT_STICKY
    }
    if (!enabled(this)) {
      stopSelf()
      return START_NOT_STICKY
    }
    startReact()
    return START_STICKY
  }

  override fun onDestroy() {
    running = null
    main.removeCallbacksAndMessages(null)
    unregisterReceiver(alarmReceiver)
    runCatching {
      getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback)
    }
    getSystemService(AlarmManager::class.java).cancel(alarmIntent())
    runCatching { reactHost()?.removeReactInstanceEventListener(reactStarted) }
    if (wakeLock.isHeld) wakeLock.release()
    super.onDestroy()
  }

  /** After a reboot or a killed process, the app's JavaScript has to start without a screen. */
  private fun startReact() {
    val host = reactHost() ?: return
    if (host.currentReactContext != null) return
    host.addReactInstanceEventListener(reactStarted)
    host.start()
  }

  private fun reactHost() = (application as? ReactApplication)?.reactHost

  fun pulse(durationMs: Long, keepAwake: Boolean) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      main.post { pulse(durationMs, keepAwake) }
      return
    }
    val duration = durationMs.coerceIn(0, MAX_PULSE_MS)
    if (keepAwake) wakeLock.acquire(duration + WAKE_LOCK_MARGIN_MS)
    val endsAt = SystemClock.uptimeMillis() + duration
    if (endsAt <= pulseEndsAt) return
    val context = reactHost()?.currentReactContext ?: return
    pulseEndsAt = endsAt
    runCatching {
      HeadlessJsTaskContext.getInstance(context)
        .startTask(HeadlessJsTaskConfig(TASK, Arguments.createMap(), duration, true))
    }.onFailure { Log.w(TAG, "Could not run background timers", it) }
  }

  private fun onScreen() =
    ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)

  private fun scheduleAlarm() {
    getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
      AlarmManager.ELAPSED_REALTIME_WAKEUP,
      SystemClock.elapsedRealtime() + ALARM_INTERVAL_MS,
      alarmIntent()
    )
  }

  private fun alarmIntent() = PendingIntent.getBroadcast(
    this,
    0,
    Intent(ACTION_ALARM).setPackage(packageName),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )

  private fun notification(): Notification {
    if (Build.VERSION.SDK_INT >= 26) {
      val channel = NotificationChannel(
        CHANNEL,
        getString(R.string.t3_background_sync_channel),
        NotificationManager.IMPORTANCE_MIN
      ).apply { setShowBadge(false) }
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(
        this,
        0,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.t3_background_sync)
      .setContentTitle(getString(R.string.t3_background_sync_text))
      .setContentIntent(open)
      .setOngoing(true)
      .setSilent(true)
      .setShowWhen(false)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setVisibility(NotificationCompat.VISIBILITY_SECRET)
      .build()
  }

  companion object {
    private const val TAG = "T3BackgroundSync"
    private const val CHANNEL = "background-sync"
    private const val NOTIFICATION_ID = 73010
    private const val ACTION_ALARM = "expo.modules.t3backgroundsync.ALARM"
    private const val TICK_INTERVAL_MS = 30_000L
    private const val TICK_PULSE_MS = 600L
    private const val CHECK_PULSE_MS = 20_000L
    private const val MAX_PULSE_MS = 60_000L
    private const val WAKE_LOCK_MARGIN_MS = 1_000L

    // Doze allows one of these about every nine minutes.
    private const val ALARM_INTERVAL_MS = 10 * 60 * 1000L

    /** Must match the headless task the app registers. */
    private const val TASK = "T3BackgroundSync"

    @Volatile var running: BackgroundSyncService? = null
      private set

    private fun prefs(context: Context) =
      context.getSharedPreferences("t3-background-sync", Context.MODE_PRIVATE)

    fun enabled(context: Context) = prefs(context).getBoolean("enabled", false)

    fun enable(context: Context) {
      prefs(context).edit().putBoolean("enabled", true).apply()
      start(context)
    }

    fun disable(context: Context) {
      prefs(context).edit().putBoolean("enabled", false).apply()
      context.stopService(Intent(context, BackgroundSyncService::class.java))
    }

    fun start(context: Context) {
      if (running != null) return
      val intent = Intent(context, BackgroundSyncService::class.java)
      try {
        ContextCompat.startForegroundService(context, intent)
      } catch (error: IllegalStateException) {
        Log.w(TAG, "Could not start background sync", error)
      }
    }
  }
}

/** Starts sync again after a reboot or an app update. */
class BackgroundSyncStartReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (BackgroundSyncService.enabled(context)) BackgroundSyncService.start(context)
  }
}
