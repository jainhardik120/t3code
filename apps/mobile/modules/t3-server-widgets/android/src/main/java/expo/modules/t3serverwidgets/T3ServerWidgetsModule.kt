package expo.modules.t3serverwidgets

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3ServerWidgetsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3ServerWidgets")

    /** Whether a widget on the home screen lacks a token that works for this server. */
    Function("needsServer") { id: String, baseUrl: String ->
      val context = appContext.reactContext ?: return@Function false
      Widgets.anyInstalled(context) && WidgetStore(context).needsServer(id, baseUrl)
    }

    /** Saves how to reach one server; the widgets refresh when that changed. */
    Function("saveServer") {
        scheme: String,
        id: String,
        label: String,
        baseUrl: String,
        token: String,
        expiresAtMs: Double ->
      val context = appContext.reactContext ?: return@Function
      val saved = WidgetStore(context).saveServer(
        scheme,
        WidgetServer(id, label, baseUrl, token, expiresAtMs.toLong())
      )
      if (saved) WidgetRefresh.now(context)
    }

    /** Forgets every server the user has removed. */
    Function("retainServers") { ids: List<String> ->
      val context = appContext.reactContext ?: return@Function
      if (WidgetStore(context).retainServers(ids.toSet())) Widgets.renderAll(context)
      Unit
    }

    Function("refresh") {
      appContext.reactContext?.let { WidgetRefresh.now(it) }
    }
  }
}
