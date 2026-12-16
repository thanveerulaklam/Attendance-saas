package expo.modules.punchpayface

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

class PunchPayFaceModule : Module() {
  private var speaker: TextToSpeech? = null
  private var speakerReady = false
  private var pendingPhrase: String? = null

  override fun definition() = ModuleDefinition {
    Name("PunchPayFace")

    OnDestroy {
      speaker?.shutdown()
      speaker = null
      closeEngine()
    }

    AsyncFunction("speak") { text: String ->
      val phrase = text.trim()
      val context = appContext.reactContext?.applicationContext
      if (phrase.isEmpty() || context == null) return@AsyncFunction
      Handler(Looper.getMainLooper()).post {
        speakOnMain(context, phrase)
      }
    }

    AsyncFunction("setGallery") { json: String ->
      invokeEngine("setGalleryJson", json)
    }

    AsyncFunction("getPerformanceStats") {
      invokeEngine("performanceStats") ?: emptyMap<String, Any>()
    }

    AsyncFunction("getDiagnosticDeviceInfo") {
      val context = appContext.reactContext
      mapOf(
        "manufacturer" to Build.MANUFACTURER,
        "model" to Build.MODEL,
        "androidVersion" to Build.VERSION.RELEASE,
        "sdkInt" to Build.VERSION.SDK_INT,
        "supportedAbis" to Build.SUPPORTED_ABIS.joinToString(", "),
        "supported64BitAbis" to Build.SUPPORTED_64_BIT_ABIS.joinToString(", "),
        "cacheDir" to (context?.cacheDir?.absolutePath ?: ""),
        "cropDir" to (context?.let { DiagnosticCrops.directory(it).absolutePath } ?: ""),
        "models" to listOf(
          assetModel(context, "face_detection_yunet_2026may.onnx", "ONNX Runtime 1.22.0 CPU"),
          assetModel(context, "mobilefacenet_sface_v1.tflite", "TensorFlow Lite 2.16.1 CPU, 4 threads"),
          assetModel(context, "blaze_face_short_range.tflite", "TensorFlow Lite 2.16.1 CPU, 4 threads"),
        ),
        "mlKit" to "ML Kit face-detection 16.1.7, fast mode, all landmarks. The model is supplied by Play services and is not a file in this APK.",
        "recognitionRuntime" to "Same SFace file for every detector: mobilefacenet_sface_v1, NHWC RGB 0–255, 112×112, 128-d, app L2-normalizes.",
      )
    }

    AsyncFunction("clearDiagnosticCrops") {
      val context = appContext.reactContext
      if (context == null) {
        false
      } else {
        DiagnosticCrops.clear(context)
        true
      }
    }

    View(FaceCameraView::class) {
      Events("onRecognition")

      Prop("active") { view: FaceCameraView, active: Boolean ->
        view.active = active
      }

      Prop("mode") { view: FaceCameraView, mode: String ->
        view.mode = mode
      }

      Prop("facePipeline") { view: FaceCameraView, pipeline: String ->
        view.facePipeline = pipeline
      }

      Prop("paused") { view: FaceCameraView, paused: Boolean ->
        view.paused = paused
      }

      Prop("enrollStep") { view: FaceCameraView, step: String ->
        view.enrollStep = step
      }

      Prop("saveCrops") { view: FaceCameraView, enabled: Boolean ->
        view.saveCrops = enabled
      }

      Prop("benchmarkDetector") { view: FaceCameraView, detector: String ->
        view.benchmarkDetector = detector
      }

      Prop("benchmarkFlipOverlay") { view: FaceCameraView, enabled: Boolean ->
        view.diagnosticFlipOverlay = enabled
      }
    }
  }

  private fun assetModel(context: Context?, name: String, runtime: String): Map<String, Any> {
    return mapOf(
      "name" to name,
      "bytes" to assetBytes(context, name),
      "runtime" to runtime,
    )
  }

  private fun assetBytes(context: Context?, name: String): Long {
    if (context == null) return -1L
    return try {
      context.assets.open(name).use { input ->
        var total = 0L
        val buffer = ByteArray(8192)
        while (true) {
          val read = input.read(buffer)
          if (read < 0) break
          total += read
        }
        total
      }
    } catch (_: Throwable) {
      -1L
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

  private fun speakOnMain(context: Context, phrase: String) {
    val engine = speaker
    if (engine == null) {
      pendingPhrase = phrase
      speaker = TextToSpeech(context) { status ->
        speakerReady = status == TextToSpeech.SUCCESS
        if (speakerReady) {
          val language = speaker?.setLanguage(Locale.ENGLISH)
          if (language == TextToSpeech.LANG_MISSING_DATA || language == TextToSpeech.LANG_NOT_SUPPORTED) {
            speaker?.language = Locale.getDefault()
          }
          speaker?.setSpeechRate(0.92f)
        }
        val next = pendingPhrase
        pendingPhrase = null
        if (speakerReady && !next.isNullOrBlank()) {
          speaker?.speak(next, TextToSpeech.QUEUE_FLUSH, null, "punchpay")
        }
      }
      return
    }
    if (!speakerReady) {
      pendingPhrase = phrase
      return
    }
    engine.speak(phrase, TextToSpeech.QUEUE_FLUSH, null, "punchpay")
  }

  private fun closeEngine() {
    try {
      engineClass().getMethod("close").invoke(engineInstance())
    } catch (_: Throwable) {
    }
  }
}
