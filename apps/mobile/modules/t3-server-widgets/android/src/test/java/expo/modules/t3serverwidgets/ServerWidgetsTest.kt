package expo.modules.t3serverwidgets

import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment

private const val WEEK = 7 * 24 * 60 * 60 * 1000L

private object ReversingCipher : TokenCipher {
  override fun encrypt(text: String) = text.reversed()
  override fun decrypt(sealed: String) = sealed.reversed()
}

@RunWith(RobolectricTestRunner::class)
class ServerWidgetsTest {
  private val context: Context = RuntimeEnvironment.getApplication()
  private val home = WidgetServer("env-1", "Home", "https://t3.example.com", "secret-token", WEEK * 4)

  private fun thread(id: String, extra: String) = """
    {"threadId":"$id","title":"Thread $id","projectTitle":"App","runStatus":null,
     "runStartedAt":null,"waitingOnUser":false,"backgroundTasks":[],"session":null,
     "usage":{"cpuPercent":1.5,"residentBytes":1048576,"processCount":1}$extra}
  """

  private fun activity(vararg threads: String) = """
    {"readAt":"2026-12-10T15:00:00.000Z",
     "host":{"cpuUtilization":null,"totalMemoryBytes":100,"availableMemoryBytes":40},
     "threads":[${threads.joinToString(",")}]}
  """

  @Test
  fun ordersThreadsByHowMuchTheyNeedYou() {
    val parsed = ServerActivity.parse(
      activity(
        thread("warm", ""),
        thread("background", ""","backgroundTasks":[{"taskId":"t","kind":"command"}]"""),
        thread(
          "working",
          ""","runStatus":"running","runStartedAt":"2026-12-10T14:00:00.000Z""""
        ),
        thread("asking", ""","runStatus":"waiting","waitingOnUser":true""")
      )
    )!!
    assertEquals(
      listOf(
        "asking" to ThreadState.NEEDS_YOU,
        "working" to ThreadState.WORKING,
        "background" to ThreadState.BACKGROUND,
        "warm" to ThreadState.WARM
      ),
      parsed.threads.map { it.id to it.state }
    )
    assertEquals(60, parsed.host.memoryUsed)
    assertNull(parsed.host.cpu)
    assertEquals(0, parsed.host.swapTotal)
  }

  @Test
  fun rejectsAnswersThatAreNotActivity() {
    assertNull(ServerActivity.parse("<html>Bad gateway</html>"))
    assertNull(ServerActivity.parse("{}"))
  }

  @Test
  fun savesOnlyChangesAndNeverTheTokenInTheClear() {
    val store = WidgetStore(context, ReversingCipher)
    assertTrue(store.saveServer("t3code", home))
    assertFalse(store.saveServer("t3code", home))
    assertTrue(store.saveServer("t3code", home.copy(token = "renewed")))
    assertEquals(listOf("renewed"), store.servers().map { it.token })
    val saved = context.getSharedPreferences("t3-server-widgets", Context.MODE_PRIVATE).all
    assertFalse(saved.values.any { it.toString().contains("renewed") })
  }

  @Test
  fun asksForATokenWhenTheSavedOneStopsWorking() {
    val store = WidgetStore(context, ReversingCipher)
    assertTrue(store.needsServer(home.id, home.baseUrl, now = 0))
    store.saveServer("t3code", home)
    assertFalse(store.needsServer(home.id, home.baseUrl, now = 0))
    assertTrue(store.needsServer(home.id, "https://moved.example.com", now = 0))
    assertTrue(store.needsServer(home.id, home.baseUrl, now = WEEK * 3 + 1))
    store.saveProblem(home.id, WidgetProblem.SIGNED_OUT)
    assertTrue(store.needsServer(home.id, home.baseUrl, now = 0))
    store.saveServer("t3code", home.copy(token = "renewed"))
    assertFalse(store.needsServer(home.id, home.baseUrl, now = 0))
  }

  @Test
  fun forgetsRemovedServersWithWhatTheyAnswered() {
    val store = WidgetStore(context, ReversingCipher)
    store.saveServer("t3code", home)
    store.saveAnswer(home.id, activity())
    assertTrue(store.retainServers(emptySet()))
    assertEquals(emptyList<WidgetServer>(), store.servers())
    assertNull(store.activity(home.id))
  }
}
