package expo.modules.t3serverwidgets

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

object WidgetRefresh {
  private const val NOW = "t3-server-widgets-now"
  private const val PERIODIC = "t3-server-widgets-periodic"

  // Android runs periodic work no more often than this.
  private const val PERIOD_MINUTES = 15L

  private val online =
    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

  fun now(context: Context) {
    if (!Widgets.anyInstalled(context)) return
    // Runs offline too, so the widget says it could not refresh instead of waiting.
    val request = OneTimeWorkRequestBuilder<WidgetRefreshWorker>()
    // Before Android 12 expedited work needs a foreground service notification.
    if (Build.VERSION.SDK_INT >= 31) {
      request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
    }
    WorkManager.getInstance(context)
      .enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, request.build())
  }

  fun schedule(context: Context) {
    val request = PeriodicWorkRequestBuilder<WidgetRefreshWorker>(
      PERIOD_MINUTES,
      TimeUnit.MINUTES
    ).setConstraints(online).build()
    WorkManager.getInstance(context)
      .enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request)
  }

  fun cancel(context: Context) {
    WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
  }
}

class WidgetRefreshWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result {
    val store = WidgetStore(applicationContext)
    for (server in store.servers()) {
      if (isStopped) return Result.success()
      fetch(store, server)
    }
    Widgets.renderAll(applicationContext)
    return Result.success()
  }

  private fun fetch(store: WidgetStore, server: WidgetServer) {
    val connection = runCatching {
      URL("${server.baseUrl.trimEnd('/')}/api/orchestration/activity").openConnection() as HttpURLConnection
    }.getOrNull() ?: return store.saveProblem(server.id, WidgetProblem.UNREACHABLE)
    try {
      connection.connectTimeout = TIMEOUT_MS
      connection.readTimeout = TIMEOUT_MS
      // A redirect could carry the token to another host.
      connection.instanceFollowRedirects = false
      connection.setRequestProperty("Authorization", "Bearer ${server.token}")
      connection.setRequestProperty("Accept", "application/json")
      when (connection.responseCode) {
        200 -> {
          val body = connection.inputStream.bufferedReader().use { it.readText() }
          if (ServerActivity.parse(body) != null) store.saveAnswer(server.id, body)
          else store.saveProblem(server.id, WidgetProblem.UNREACHABLE)
        }
        401, 403 -> store.saveProblem(server.id, WidgetProblem.SIGNED_OUT)
        else -> store.saveProblem(server.id, WidgetProblem.UNREACHABLE)
      }
    } catch (_: Exception) {
      store.saveProblem(server.id, WidgetProblem.UNREACHABLE)
    } finally {
      connection.disconnect()
    }
  }

  private companion object {
    const val TIMEOUT_MS = 15_000
  }
}

/** The widget refresh button, and silent pushes forwarded by the messaging service. */
class WidgetRefreshReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.getBooleanExtra(EXTRA_FROM_USER, false)) Widgets.renderAll(context, updating = true)
    WidgetRefresh.now(context)
  }

  companion object {
    const val EXTRA_FROM_USER = "fromUser"
  }
}
