package expo.modules.punchpayface

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PunchPayFaceModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PunchPayFace")

    OnDestroy {
      closeEngine()
    }

    AsyncFunction("setGallery") { json: String ->
      invokeEngine("setGalleryJson", json)
    }

    AsyncFunction("getPerformanceStats") {
      invokeEngine("performanceStats") ?: emptyMap<String, Any>()
    }

    View(FaceCameraView::class) {
      Events("onRecognition")

      Prop("active") { view: FaceCameraView, active: Boolean ->
        view.active = active
      }

      Prop("mode") { view: FaceCameraView, mode: String ->
        view.mode = mode
      }

      Prop("paused") { view: FaceCameraView, paused: Boolean ->
        view.paused = paused
      }

      Prop("enrollStep") { view: FaceCameraView, step: String ->
        view.enrollStep = step
      }
    }
  }

  private fun engineClass(): Class<*> = Class.forName("expo.modules.punchpayface.FaceEngine")

  private fun engineInstance(): Any = engineClass().getField("INSTANCE").get(null)!!

  private fun invokeEngine(method: String, arg: String? = null): Any? {
    return try {
      val engine = engineClass()
      val instance = engineInstance()
      if (arg == null) {
        engine.getMethod(method).invoke(instance)
      } else {
        engine.getMethod(method, String::class.java).invoke(instance, arg)
      }
    } catch (err: Throwable) {
      throw err.cause ?: err
    }
  }

  private fun closeEngine() {
    try {
      engineClass().getMethod("close").invoke(engineInstance())
    } catch (_: Throwable) {
    }
  }
}
