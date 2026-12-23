package expo.modules.t3serverwidgets

import java.time.Instant
import org.json.JSONObject

enum class ThreadState { NEEDS_YOU, WORKING, BACKGROUND, WARM }

data class ActiveThread(
  val id: String,
  val title: String,
  val project: String,
  val state: ThreadState,
  val startedAtMs: Long?,
  val cpuPercent: Double,
  val memoryBytes: Long
)

data class HostUsage(
  val cpu: Double?,
  val memoryUsed: Long,
  val memoryTotal: Long,
  val swapUsed: Long,
  val swapTotal: Long,
  val diskUsed: Long,
  val diskTotal: Long
)

/** The parts of `GET /api/orchestration/activity` the widgets show. */
data class ServerActivity(
  val readAtMs: Long,
  val host: HostUsage,
  val threads: List<ActiveThread>
) {
  companion object {
    fun parse(json: String): ServerActivity? = runCatching {
      val root = JSONObject(json)
      ServerActivity(
        readAtMs = Instant.parse(root.getString("readAt")).toEpochMilli(),
        host = host(root.getJSONObject("host")),
        threads = threads(root)
      )
    }.getOrNull()

    private fun host(host: JSONObject): HostUsage {
      val memoryTotal = host.optLong("totalMemoryBytes")
      val swapTotal = host.optLong("swapTotalBytes")
      val diskTotal = host.optLong("diskTotalBytes")
      return HostUsage(
        cpu = if (host.isNull("cpuUtilization")) null else host.getDouble("cpuUtilization"),
        memoryUsed = memoryTotal - host.optLong("availableMemoryBytes"),
        memoryTotal = memoryTotal,
        swapUsed = swapTotal - host.optLong("swapFreeBytes"),
        swapTotal = swapTotal,
        diskUsed = diskTotal - host.optLong("diskFreeBytes"),
        diskTotal = diskTotal
      )
    }

    private fun threads(root: JSONObject): List<ActiveThread> {
      val rows = root.getJSONArray("threads")
      return (0 until rows.length()).map { index ->
        val row = rows.getJSONObject(index)
        val usage = row.getJSONObject("usage")
        ActiveThread(
          id = row.getString("threadId"),
          title = row.getString("title"),
          project = row.optString("projectTitle"),
          state = state(row),
          startedAtMs = if (row.isNull("runStartedAt")) null else {
            Instant.parse(row.getString("runStartedAt")).toEpochMilli()
          },
          cpuPercent = usage.getDouble("cpuPercent"),
          memoryBytes = usage.getLong("residentBytes")
        )
      }.sortedWith(compareBy<ActiveThread> { it.state }.thenByDescending { it.cpuPercent })
    }

    private fun state(row: JSONObject): ThreadState = when {
      row.optBoolean("waitingOnUser") -> ThreadState.NEEDS_YOU
      !row.isNull("runStatus") -> ThreadState.WORKING
      (row.optJSONArray("backgroundTasks")?.length() ?: 0) > 0 -> ThreadState.BACKGROUND
      else -> ThreadState.WARM
    }
  }
}
