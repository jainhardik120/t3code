package expo.modules.t3serverwidgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.text.format.DateFormat
import android.view.View
import android.widget.RemoteViews
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

abstract class T3Widget : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    ids.forEach { Widgets.render(context, manager, javaClass, it) }
    WidgetRefresh.schedule(context)
    WidgetRefresh.now(context)
  }

  override fun onAppWidgetOptionsChanged(
    context: Context,
    manager: AppWidgetManager,
    id: Int,
    options: Bundle
  ) = Widgets.render(context, manager, javaClass, id)

  override fun onDisabled(context: Context) {
    if (!Widgets.anyInstalled(context)) WidgetRefresh.cancel(context)
  }
}

class ServerStatusWidget : T3Widget()

class ActiveThreadsWidget : T3Widget()

object Widgets {
  private val providers = listOf(ServerStatusWidget::class.java, ActiveThreadsWidget::class.java)

  private const val METRIC_HEADER_DP = 60
  private const val METRIC_ROW_DP = 28
  private const val THREAD_HEADER_DP = 64
  private const val THREAD_ROW_DP = 46

  private fun ids(context: Context, provider: Class<*>): IntArray =
    AppWidgetManager.getInstance(context)
      .getAppWidgetIds(ComponentName(context, provider))

  fun anyInstalled(context: Context): Boolean = providers.any { ids(context, it).isNotEmpty() }

  fun renderAll(context: Context, updating: Boolean = false) {
    val manager = AppWidgetManager.getInstance(context)
    for (provider in providers) {
      ids(context, provider).forEach { render(context, manager, provider, it, updating) }
    }
  }

  fun render(
    context: Context,
    manager: AppWidgetManager,
    provider: Class<*>,
    id: Int,
    updating: Boolean = false
  ) {
    // Portrait launchers report the widget's real height as the maximum.
    val heightDp = manager.getAppWidgetOptions(id)
      .getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
      .let { if (it > 0) it else 180 }
    val store = WidgetStore(context)
    val views = if (provider == ServerStatusWidget::class.java) {
      serverStatus(context, store, heightDp, updating)
    } else {
      activeThreads(context, store, heightDp, updating)
    }
    manager.updateAppWidget(id, views)
  }

  private fun serverStatus(
    context: Context,
    store: WidgetStore,
    heightDp: Int,
    updating: Boolean
  ): RemoteViews {
    val views = RemoteViews(context.packageName, R.layout.t3_widget_server)
    val server = store.servers().firstOrNull()
    val activity = server?.let { store.activity(it.id) }
    header(
      context,
      views,
      server?.label ?: context.getString(R.string.t3_widget_server_name),
      status(context, store, listOfNotNull(server), updating)
    )
    views.removeAllViews(R.id.t3_widget_rows)
    showMessage(
      views,
      when {
        server == null -> context.getString(R.string.t3_widget_connect)
        activity == null -> context.getString(R.string.t3_widget_loading)
        else -> null
      }
    )
    val metrics = activity?.let { metrics(context, it.host) }.orEmpty()
    metrics.take(((heightDp - METRIC_HEADER_DP) / METRIC_ROW_DP).coerceAtLeast(1)).forEach {
      val row = RemoteViews(context.packageName, R.layout.t3_widget_metric)
      row.setTextViewText(R.id.t3_widget_metric_label, it.label)
      row.setTextViewText(R.id.t3_widget_metric_value, it.value)
      val percent = (it.share * 100).roundToInt().coerceIn(0, 100)
      val bar = when {
        it.share >= 0.9 -> R.id.t3_widget_bar_high
        it.share >= 0.75 -> R.id.t3_widget_bar_medium
        else -> R.id.t3_widget_bar_low
      }
      row.setViewVisibility(bar, View.VISIBLE)
      row.setProgressBar(bar, 100, percent, false)
      views.addView(R.id.t3_widget_rows, row)
    }
    return views
  }

  private data class Metric(val label: String, val value: String, val share: Double)

  private fun metrics(context: Context, host: HostUsage): List<Metric> = buildList {
    val cpu = host.cpu
    add(
      Metric(
        context.getString(R.string.t3_widget_cpu),
        if (cpu == null) "–" else "${(cpu * 100).roundToInt()}%",
        cpu ?: 0.0
      )
    )
    fun space(label: Int, used: Long, total: Long) {
      if (total <= 0) return
      val value = "${gigabytes(used)} / ${gigabytes(total)} GB"
      add(Metric(context.getString(label), value, used.toDouble() / total))
    }
    space(R.string.t3_widget_memory, host.memoryUsed, host.memoryTotal)
    space(R.string.t3_widget_swap, host.swapUsed, host.swapTotal)
    space(R.string.t3_widget_disk, host.diskUsed, host.diskTotal)
  }

  private fun gigabytes(bytes: Long): String {
    val value = bytes / 1024.0 / 1024.0 / 1024.0
    return String.format(Locale.getDefault(), if (value >= 100) "%.0f" else "%.1f", value)
  }

  fun memory(bytes: Long): String {
    val megabytes = bytes / 1024.0 / 1024.0
    return if (megabytes >= 1024) "${gigabytes(bytes)} GB" else "${megabytes.roundToInt()} MB"
  }

  private fun activeThreads(
    context: Context,
    store: WidgetStore,
    heightDp: Int,
    updating: Boolean
  ): RemoteViews {
    val views = RemoteViews(context.packageName, R.layout.t3_widget_threads)
    val servers = store.servers()
    val answered = servers.mapNotNull { server -> store.activity(server.id)?.let { server to it } }
    val threads = answered
      .flatMap { (server, activity) -> activity.threads.map { server to it } }
      .sortedBy { (_, thread) -> thread.state }
    val title = context.getString(R.string.t3_widget_threads_name)
    header(
      context,
      views,
      if (threads.isEmpty()) title else "$title · ${threads.size}",
      status(context, store, servers, updating)
    )
    views.removeAllViews(R.id.t3_widget_rows)
    showMessage(
      views,
      when {
        servers.isEmpty() -> context.getString(R.string.t3_widget_connect)
        answered.isEmpty() -> context.getString(R.string.t3_widget_loading)
        threads.isEmpty() -> context.getString(R.string.t3_widget_no_threads)
        else -> null
      }
    )
    val capacity = ((heightDp - THREAD_HEADER_DP) / THREAD_ROW_DP).coerceAtLeast(1)
    val shown = threads.take(capacity)
    shown.forEach { (server, thread) ->
      views.addView(R.id.t3_widget_rows, threadRow(context, store.scheme, server, thread))
    }
    val hidden = threads.size - shown.size
    views.setViewVisibility(
      R.id.t3_widget_more,
      if (hidden > 0) View.VISIBLE else View.GONE
    )
    views.setTextViewText(
      R.id.t3_widget_more,
      context.getString(R.string.t3_widget_more, hidden)
    )
    return views
  }

  private fun threadRow(
    context: Context,
    scheme: String,
    server: WidgetServer,
    thread: ActiveThread
  ): RemoteViews {
    val row = RemoteViews(context.packageName, R.layout.t3_widget_thread)
    val (dot, label) = when (thread.state) {
      ThreadState.NEEDS_YOU -> R.drawable.t3_widget_dot_needs_you to R.string.t3_widget_needs_you
      ThreadState.WORKING -> R.drawable.t3_widget_dot_working to R.string.t3_widget_working
      ThreadState.BACKGROUND -> R.drawable.t3_widget_dot_background to R.string.t3_widget_background
      ThreadState.WARM -> R.drawable.t3_widget_dot_warm to R.string.t3_widget_warm
    }
    row.setImageViewResource(R.id.t3_widget_dot, dot)
    row.setTextViewText(R.id.t3_widget_thread_title, thread.title)
    row.setTextViewText(
      R.id.t3_widget_thread_detail,
      listOf(context.getString(label), thread.project).filter { it.isNotBlank() }
        .joinToString(" · ")
    )
    val usage = buildList {
      if (thread.cpuPercent >= 0.5) add("${thread.cpuPercent.roundToInt()}%")
      if (thread.memoryBytes > 0) add(memory(thread.memoryBytes))
    }.joinToString(" · ")
    row.setTextViewText(R.id.t3_widget_thread_usage, usage)
    row.setViewVisibility(
      R.id.t3_widget_thread_usage,
      if (usage.isEmpty()) View.GONE else View.VISIBLE
    )
    val startedAt = thread.startedAtMs
    if (thread.state == ThreadState.WORKING && startedAt != null) {
      val elapsed = (System.currentTimeMillis() - startedAt).coerceAtLeast(0)
      row.setViewVisibility(R.id.t3_widget_thread_time, View.VISIBLE)
      row.setChronometer(
        R.id.t3_widget_thread_time,
        SystemClock.elapsedRealtime() - elapsed,
        null,
        true
      )
    }
    val uri = Uri.Builder().scheme(scheme).authority("threads")
      .appendPath(server.id).appendPath(thread.id).build()
    row.setOnClickPendingIntent(R.id.t3_widget_thread, openApp(context, uri))
    return row
  }

  private fun header(context: Context, views: RemoteViews, title: String, status: String) {
    views.setTextViewText(R.id.t3_widget_title, title)
    views.setTextViewText(R.id.t3_widget_status, status)
    views.setOnClickPendingIntent(R.id.t3_widget_root, openApp(context, null))
    val refresh = Intent(context, WidgetRefreshReceiver::class.java)
      .putExtra(WidgetRefreshReceiver.EXTRA_FROM_USER, true)
    views.setOnClickPendingIntent(
      R.id.t3_widget_refresh,
      PendingIntent.getBroadcast(
        context,
        0,
        refresh,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    )
  }

  private fun showMessage(views: RemoteViews, message: String?) {
    views.setViewVisibility(
      R.id.t3_widget_message,
      if (message == null) View.GONE else View.VISIBLE
    )
    views.setTextViewText(R.id.t3_widget_message, message.orEmpty())
  }

  private fun status(
    context: Context,
    store: WidgetStore,
    servers: List<WidgetServer>,
    updating: Boolean
  ): String {
    if (updating) return context.getString(R.string.t3_widget_updating)
    val problem = servers.firstNotNullOfOrNull { store.problem(it.id) }
    val readAt = servers.mapNotNull { store.activity(it.id)?.readAtMs }.minOrNull()
    val time = readAt?.let { DateFormat.getTimeFormat(context).format(Date(it)) }
    return when (problem) {
      WidgetProblem.SIGNED_OUT -> context.getString(R.string.t3_widget_signed_out)
      WidgetProblem.UNREACHABLE ->
        if (time == null) context.getString(R.string.t3_widget_unreachable)
        else context.getString(R.string.t3_widget_unreachable_since, time)
      null -> time.orEmpty()
    }
  }

  private fun openApp(context: Context, uri: Uri?): PendingIntent? {
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    if (uri != null) intent.setAction(Intent.ACTION_VIEW).setData(uri)
    intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      uri?.hashCode() ?: 0,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}
