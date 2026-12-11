package expo.modules.punchpayface

import android.content.Context
import android.widget.FrameLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class FaceCameraView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  internal val onRecognition by EventDispatcher<Map<String, Any?>>()
  internal val previewHost = FrameLayout(context)
  private var session: Any? = null

  var active: Boolean = false
    set(value) {
      field = value
      if (value) startSession() else stopSession()
    }

  var mode: String = "recognize"
  var paused: Boolean = false
    set(value) {
      field = value
      invokeSession("onPausedChanged")
    }
  var enrollStep: String = "straight"
    set(value) {
      field = value
      invokeSession("onEnrollStepChanged")
    }

  init {
    clipChildren = false
    clipToPadding = false
    addView(previewHost, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  override fun onDetachedFromWindow() {
    stopSession()
    super.onDetachedFromWindow()
  }

  private fun startSession() {
    try {
      if (session == null) {
        session = Class.forName("expo.modules.punchpayface.FaceCameraSession")
          .getConstructor(FaceCameraView::class.java)
          .newInstance(this)
      }
      session!!.javaClass.getMethod("start").invoke(session)
    } catch (err: Throwable) {
      val cause = err.cause ?: err
      onRecognition(mapOf("type" to "status", "message" to (cause.message ?: "Camera could not start")))
    }
  }

  private fun stopSession() {
    try {
      session?.javaClass?.getMethod("stop")?.invoke(session)
    } catch (_: Throwable) {
    }
  }

  private fun invokeSession(method: String) {
    try {
      session?.javaClass?.getMethod(method)?.invoke(session)
    } catch (_: Throwable) {
    }
  }
}
