package expo.modules.t3serverwidgets

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

data class WidgetServer(
  val id: String,
  val label: String,
  val baseUrl: String,
  val token: String,
  val expiresAtMs: Long
)

/** Encrypts server tokens with a key that never leaves the Android Keystore. */
interface TokenCipher {
  fun encrypt(text: String): String

  /** Null when the text was sealed by a key this install no longer has. */
  fun decrypt(sealed: String): String?
}

private object KeystoreTokenCipher : TokenCipher {
  private const val ALIAS = "t3-server-widgets"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val IV_BYTES = 12

  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
        ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build()
    )
    return generator.generateKey()
  }

  override fun encrypt(text: String): String {
    val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key()) }
    return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
  }

  override fun decrypt(sealed: String): String? = runCatching {
    val bytes = Base64.decode(sealed, Base64.NO_WRAP)
    val spec = GCMParameterSpec(128, bytes, 0, IV_BYTES)
    val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.DECRYPT_MODE, key(), spec) }
    String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
  }.getOrNull()
}

/** The servers the app last connected to, and the last answer each one gave the widgets. */
class WidgetStore(
  context: Context,
  private val cipher: TokenCipher = KeystoreTokenCipher
) {
  private val prefs = context.getSharedPreferences("t3-server-widgets", Context.MODE_PRIVATE)

  val scheme: String get() = prefs.getString("scheme", null) ?: "t3code"

  fun servers(): List<WidgetServer> {
    val saved = JSONArray(prefs.getString("servers", null) ?: "[]")
    return (0 until saved.length()).mapNotNull { index ->
      val row = saved.getJSONObject(index)
      val token = cipher.decrypt(row.getString("token")) ?: return@mapNotNull null
      WidgetServer(
        row.getString("id"),
        row.getString("label"),
        row.getString("baseUrl"),
        token,
        row.getLong("expiresAtMs")
      )
    }
  }

  fun needsServer(
    id: String,
    baseUrl: String,
    now: Long = System.currentTimeMillis()
  ): Boolean {
    val saved = servers().firstOrNull { it.id == id } ?: return true
    return saved.baseUrl != baseUrl || saved.expiresAtMs - now < RENEW_BEFORE_MS ||
      problem(id) == WidgetProblem.SIGNED_OUT
  }

  /** True when this changed what the widgets read. */
  @Synchronized
  fun saveServer(scheme: String, server: WidgetServer): Boolean {
    val previous = servers()
    if (server in previous && scheme == this.scheme) return false
    val index = previous.indexOfFirst { it.id == server.id }
    write(
      if (index < 0) previous + server
      else previous.map { if (it.id == server.id) server else it }
    )
    prefs.edit().putString("scheme", scheme).remove("problem:${server.id}").apply()
    return true
  }

  @Synchronized
  fun retainServers(ids: Set<String>): Boolean {
    val previous = servers()
    val kept = previous.filter { it.id in ids }
    if (kept.size == previous.size) return false
    write(kept)
    val editor = prefs.edit()
    previous.filter { it.id !in ids }.forEach {
      editor.remove("answer:${it.id}").remove("problem:${it.id}")
    }
    editor.apply()
    return true
  }

  private fun write(servers: List<WidgetServer>) {
    val rows = JSONArray()
    servers.forEach {
      rows.put(
        JSONObject().put("id", it.id).put("label", it.label).put("baseUrl", it.baseUrl)
          .put("token", cipher.encrypt(it.token)).put("expiresAtMs", it.expiresAtMs)
      )
    }
    prefs.edit().putString("servers", rows.toString()).apply()
  }

  fun activity(serverId: String): ServerActivity? =
    prefs.getString("answer:$serverId", null)?.let { ServerActivity.parse(it) }

  /** When the last refresh of this server failed, why; null after one that worked. */
  fun problem(serverId: String): WidgetProblem? =
    prefs.getString("problem:$serverId", null)?.let { name ->
      WidgetProblem.entries.firstOrNull { it.name == name }
    }

  fun saveAnswer(serverId: String, json: String) =
    prefs.edit().putString("answer:$serverId", json).remove("problem:$serverId").apply()

  fun saveProblem(serverId: String, problem: WidgetProblem) =
    prefs.edit().putString("problem:$serverId", problem.name).apply()

  private companion object {
    const val RENEW_BEFORE_MS = 7 * 24 * 60 * 60 * 1000L
  }
}

enum class WidgetProblem { SIGNED_OUT, UNREACHABLE }
