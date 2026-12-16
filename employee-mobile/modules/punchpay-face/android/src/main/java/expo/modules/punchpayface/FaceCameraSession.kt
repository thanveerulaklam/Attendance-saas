package expo.modules.punchpayface

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.util.Size
import android.view.Surface
import android.view.ViewGroup
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.camera.view.transform.CoordinateTransform
import androidx.camera.view.transform.ImageProxyTransformFactory
import androidx.lifecycle.LifecycleOwner
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.common.MlKit
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.Face
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import com.google.mlkit.vision.face.FaceLandmark
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.atan2

class FaceCameraSession(private val host: FaceCameraView) {
  private val previewView = PreviewView(host.context)
  private val cameraExecutor = Executors.newSingleThreadExecutor()
  private val busy = AtomicBoolean(false)
  private var detector: com.google.mlkit.vision.face.FaceDetector? = null
  private val yunet = YuNetDetector()
  private var cameraProvider: ProcessCameraProvider? = null
  private var started = false
  private var lastStatus = ""
  private var confirmId = -1
  private var confirmStreak = 0
  private var holdEmployee = -1
  private var capturedStep = ""
  private var uprightBitmap: Bitmap? = null
  private val alignedBitmap = Bitmap.createBitmap(FaceAligner.SIZE, FaceAligner.SIZE, Bitmap.Config.ARGB_8888)

  init {
    previewView.scaleX = -1f
    previewView.implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    previewView.scaleType = PreviewView.ScaleType.FILL_CENTER
    host.previewHost.removeAllViews()
    host.previewHost.addView(
      previewView,
      ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    )
    host.requestLayout()
  }

  fun start() {
    if (started) return
    val activity = host.appContext.currentActivity as? LifecycleOwner ?: run {
      emitStatus("Camera is not ready")
      return
    }
    val context = host.appContext.reactContext ?: host.context
    emitStatus("Starting camera…")
    host.post { waitForPreview { bindWhenReady(activity, context) } }
  }

  private fun waitForPreview(attempts: Int = 0, onReady: () -> Unit) {
    if (!host.active) return
    if ((previewView.isAttachedToWindow && previewView.width > 0 && previewView.height > 0) || attempts >= 20) {
      onReady()
      return
    }
    host.requestLayout()
    previewView.post { waitForPreview(attempts + 1, onReady) }
  }

  private fun bindWhenReady(activity: LifecycleOwner, context: Context) {
    cameraExecutor.execute {
      try {
        ensureMlKit(context)
        val provider = ProcessCameraProvider.getInstance(context).get()
        host.post {
          if (!host.active) return@post
          bind(provider, activity)
        }
        FaceEngine.initialize(context)
      } catch (err: Throwable) {
        emitStatus(err.message ?: "Face recognition could not start")
      }
    }
  }

  private fun ensureMlKit(context: Context) {
    try {
      MlKit.initialize(context.applicationContext)
    } catch (_: IllegalStateException) {
      // Already initialized.
    }
    if (detector == null) {
      detector = FaceDetection.getClient(
        FaceDetectorOptions.Builder()
          .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
          .setLandmarkMode(FaceDetectorOptions.LANDMARK_MODE_ALL)
          .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_NONE)
          .setMinFaceSize(0.12f)
          .build()
      )
    }
  }

  fun stop() {
    started = false
    cameraProvider?.unbindAll()
    confirmId = -1
    confirmStreak = 0
    holdEmployee = -1
    if (!busy.get()) yunet.close()
  }

  fun onPausedChanged() {
    confirmId = -1
    confirmStreak = 0
    holdEmployee = -1
  }

  fun onEnrollStepChanged() {
    capturedStep = ""
  }

  private fun bind(provider: ProcessCameraProvider, owner: LifecycleOwner) {
    cameraProvider = provider
    val rotation = previewView.display?.rotation ?: Surface.ROTATION_0
    val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
    preview.targetRotation = rotation
    val analysis = ImageAnalysis.Builder()
      .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
      .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
      .setTargetResolution(Size(640, 480))
      .build()
    analysis.targetRotation = rotation
    analysis.setAnalyzer(cameraExecutor) { image -> analyze(image) }
    provider.unbindAll()
    provider.bindToLifecycle(owner, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis)
    started = true
    emitStatus(
      when (host.mode) {
        "enroll" -> "Look at the camera"
        "diagnose" -> "Diagnostic camera ready"
        else -> "Ready — look at the camera"
      }
    )
  }

  private fun analyze(image: ImageProxy) {
    if (!host.active || host.paused || !busy.compareAndSet(false, true)) {
      image.close()
      return
    }
    val startedAt = System.nanoTime()
    var imageOpen = true
    try {
      val bitmap = uprightBitmap(image)
      if (host.mode == "diagnose") {
        val crop = image.cropRect
        host.diagnosticRotation = image.imageInfo.rotationDegrees
        host.diagnosticBufferWidth = image.width
        host.diagnosticBufferHeight = image.height
        host.diagnosticCropLeft = crop.left
        host.diagnosticCropTop = crop.top
        host.diagnosticCropWidth = crop.width()
        host.diagnosticCropHeight = crop.height()
        val mapping = analysisToPreview(image)
        host.diagnosticToView = mapping.matrix
        host.diagnosticTransformReason = mapping.reason
        host.diagnosticPreviewWidth = mapping.previewWidth
        host.diagnosticPreviewHeight = mapping.previewHeight
        image.close()
        imageOpen = false
        try {
          Class.forName("expo.modules.punchpayface.FaceDiagnosticAnalyzer")
            .getMethod(
              "analyze",
              FaceCameraView::class.java,
              Bitmap::class.java,
              java.lang.Long.TYPE,
            )
            .invoke(null, host, bitmap, startedAt)
        } catch (err: Throwable) {
          val cause = err.cause ?: err
          emitStatus(cause.message ?: "Face diagnostic failed")
        }
        return
      }
      image.close()
      imageOpen = false
      if (host.facePipeline == "yunet_sface_v2") {
        analyzeYuNet(bitmap, startedAt)
        return
      }
      val detectedAt = System.nanoTime()
      val faceDetector = detector ?: run {
        emitStatus("Face detector is not ready")
        return
      }
      val faces = Tasks.await(faceDetector.process(InputImage.fromBitmap(bitmap, 0)))
      val detectionMs = (System.nanoTime() - detectedAt) / 1_000_000
      if (faces.size != 1) {
        confirmId = -1
        confirmStreak = 0
        holdEmployee = -1
        emitStatus(if (faces.isEmpty()) "Ready — look at the camera" else "Only one face should be visible")
        return
      }
      val face = faces[0]
      val rejection = reject(bitmap, face)
      if (rejection != null) {
        confirmId = -1
        confirmStreak = 0
        emitStatus(rejection)
        return
      }
      val cropStarted = System.nanoTime()
      val points = landmarks(face) ?: run {
        emitStatus("Look at the camera")
        return
      }
      FaceAligner.warp(bitmap, points, alignedBitmap)
      val cropMs = (System.nanoTime() - cropStarted) / 1_000_000
      val inferStarted = System.nanoTime()
      val embedding = FaceEngine.embed(alignedBitmap)
      val inferenceMs = (System.nanoTime() - inferStarted) / 1_000_000
      if (embedding == null) {
        emitStatus("Could not read the face")
        return
      }
      val matchStarted = System.nanoTime()
      if (host.mode == "enroll") {
        if (capturedStep != host.enrollStep) {
          capturedStep = host.enrollStep
          host.onRecognition(
            mapOf(
              "type" to "sample",
              "step" to host.enrollStep,
              "embedding" to embedding.toList(),
              "dimension" to embedding.size,
            )
          )
        }
        return
      }
      val candidate = if (host.mode == "calibrate") FaceEngine.topCandidate(embedding) else FaceEngine.match(embedding)
      val matchMs = (System.nanoTime() - matchStarted) / 1_000_000
      val totalMs = (System.nanoTime() - startedAt) / 1_000_000
      FaceEngine.recordTiming("face_detection_ms", detectionMs)
      FaceEngine.recordTiming("crop_ms", cropMs)
      FaceEngine.recordTiming("inference_ms", inferenceMs)
      FaceEngine.recordTiming("matching_ms", matchMs)
      FaceEngine.recordTiming("total_recognition_ms", totalMs)
      if (host.mode == "calibrate") {
        host.onRecognition(
          mapOf(
            "type" to "calibration",
            "employeeId" to (candidate?.employeeId ?: 0),
            "name" to (candidate?.name ?: ""),
            "similarity" to (candidate?.similarity ?: 0f),
            "threshold" to FaceEngine.threshold,
            "matched" to (candidate != null && candidate.similarity >= FaceEngine.threshold),
            "detectionMs" to detectionMs,
            "cropMs" to cropMs,
            "inferenceMs" to inferenceMs,
            "matchingMs" to matchMs,
            "totalMs" to totalMs,
          )
        )
        return
      }
      if (candidate == null || host.paused || candidate.employeeId == holdEmployee) {
        if (candidate == null) {
          confirmId = -1
          confirmStreak = 0
          emitStatus("Face not recognized — try again")
        }
        return
      }
      if (candidate.employeeId == confirmId) confirmStreak += 1 else {
        confirmId = candidate.employeeId
        confirmStreak = 1
      }
      if (confirmStreak < 2) {
        emitStatus("Recognizing…")
        return
      }
      holdEmployee = candidate.employeeId
      host.onRecognition(
        mapOf(
          "type" to "match",
          "employeeId" to candidate.employeeId,
          "name" to candidate.name,
          "similarity" to candidate.similarity,
          "threshold" to FaceEngine.threshold,
          "embedding" to embedding.toList(),
          "dimension" to embedding.size,
          "detectionMs" to detectionMs,
          "cropMs" to cropMs,
          "inferenceMs" to inferenceMs,
          "matchingMs" to matchMs,
          "totalMs" to totalMs,
        )
      )
    } catch (err: Throwable) {
      if (imageOpen) image.close()
      emitStatus(err.message ?: "Face recognition failed")
    } finally {
      busy.set(false)
    }
  }

  /**
   * Maps the upright full-buffer analysis bitmap into preview coordinates.
   * PreviewView.getOutputTransform() requires the main thread. The analysis
   * bitmap is not mirrored. TextureView mode folds the view matrix, including
   * scaleX = -1, into that transform.
   */
  private fun analysisToPreview(image: ImageProxy): PreviewMapping {
    val source = try {
      val factory = ImageProxyTransformFactory()
      factory.setUsingRotationDegrees(true)
      factory.setUsingCropRect(false)
      factory.getOutputTransform(image)
    } catch (err: Throwable) {
      return PreviewMapping(null, err.message ?: "ImageProxy OutputTransform failed", previewView.width, previewView.height)
    }
    val slot = arrayOfNulls<PreviewMapping>(1)
    val latch = CountDownLatch(1)
    val posted = host.post {
      try {
        val width = previewView.width
        val height = previewView.height
        val target = previewView.outputTransform
        if (target == null) {
          slot[0] = PreviewMapping(null, "PreviewView transform info is not ready", width, height)
        } else {
          val coordinate = CoordinateTransform(source, target)
          val matrix = Matrix()
          coordinate.transform(matrix)
          val values = FloatArray(9)
          matrix.getValues(values)
          slot[0] = PreviewMapping(values, "ready", width, height)
        }
      } catch (err: Throwable) {
        slot[0] = PreviewMapping(null, err.message ?: "CoordinateTransform failed", previewView.width, previewView.height)
      } finally {
        latch.countDown()
      }
    }
    if (!posted) {
      return PreviewMapping(null, "Preview view is not attached to a window", previewView.width, previewView.height)
    }
    if (!latch.await(100, TimeUnit.MILLISECONDS)) {
      return PreviewMapping(null, "Timed out waiting for the main thread", previewView.width, previewView.height)
    }
    return slot[0] ?: PreviewMapping(null, "Preview transform missing", previewView.width, previewView.height)
  }

  private data class PreviewMapping(
    val matrix: FloatArray?,
    val reason: String,
    val previewWidth: Int,
    val previewHeight: Int,
  )

  private fun reject(bitmap: Bitmap, face: Face): String? {
    val box = face.boundingBox
    if (box.width() < 110 || box.height() < 110) return "Move closer"
    val yaw = face.headEulerAngleY
    val pitch = face.headEulerAngleX
    val roll = face.headEulerAngleZ
    if (abs(roll) > 25f || abs(pitch) > 22f) return "Keep your face straight"
    val centerX = box.exactCenterX()
    val centerY = box.exactCenterY()
    if (abs(centerX - bitmap.width / 2f) > bitmap.width * 0.30f) return "Center your face"
    if (abs(centerY - bitmap.height / 2f) > bitmap.height * 0.34f) return "Center your face"
    if (host.mode == "enroll") {
      return when (host.enrollStep) {
        "left" -> if (yaw < 12f) "Turn slightly to your left" else null
        "right" -> if (yaw > -12f) "Turn slightly to your right" else null
        else -> if (abs(yaw) > 12f) "Look straight at the camera" else null
      }
    }
    if (abs(yaw) > 35f) return "Look at the camera"
    return null
  }

  private fun landmarks(face: Face): Array<FloatArray>? {
    val rightEye = face.getLandmark(FaceLandmark.RIGHT_EYE)?.position ?: return null
    val leftEye = face.getLandmark(FaceLandmark.LEFT_EYE)?.position ?: return null
    val nose = face.getLandmark(FaceLandmark.NOSE_BASE)?.position ?: return null
    val mouthRight = face.getLandmark(FaceLandmark.MOUTH_RIGHT)?.position ?: return null
    val mouthLeft = face.getLandmark(FaceLandmark.MOUTH_LEFT)?.position ?: return null
    return arrayOf(
      floatArrayOf(rightEye.x, rightEye.y),
      floatArrayOf(leftEye.x, leftEye.y),
      floatArrayOf(nose.x, nose.y),
      floatArrayOf(mouthRight.x, mouthRight.y),
      floatArrayOf(mouthLeft.x, mouthLeft.y),
    )
  }

  private fun uprightBitmap(image: ImageProxy): Bitmap {
    val plane = image.planes[0]
    val buffer = plane.buffer
    val width = image.width
    val height = image.height
    val rowStride = plane.rowStride
    val pixelStride = plane.pixelStride
    val raw = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val pixels = IntArray(width * height)
    buffer.rewind()
    val row = ByteArray(rowStride)
    for (y in 0 until height) {
      val available = buffer.remaining()
      if (available <= 0) break
      buffer.get(row, 0, rowStride.coerceAtMost(available))
      for (x in 0 until width) {
        val index = x * pixelStride
        if (index + 2 >= row.size) break
        val r = row[index].toInt() and 0xFF
        val g = row[index + 1].toInt() and 0xFF
        val b = row[index + 2].toInt() and 0xFF
        pixels[y * width + x] = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
      }
    }
    raw.setPixels(pixels, 0, width, 0, 0, width, height)
    val rotation = image.imageInfo.rotationDegrees
    if (rotation == 0) {
      uprightBitmap?.recycle()
      uprightBitmap = raw
      return raw
    }
    val matrix = Matrix().apply { postRotate(rotation.toFloat()) }
    val rotated = Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, matrix, true)
    raw.recycle()
    uprightBitmap?.recycle()
    uprightBitmap = rotated
    return rotated
  }

  private fun analyzeYuNet(bitmap: Bitmap, startedAt: Long) {
    yunet.open(host.context.applicationContext)
    val found = yunet.detect(bitmap)
    if (found.faceCount != 1 || found.landmarks == null || found.box == null) {
      confirmId = -1
      confirmStreak = 0
      holdEmployee = -1
      emitStatus(if (found.faceCount > 1) "Only one face should be visible" else "Ready — look at the camera")
      return
    }
    val points = found.landmarks
    val quality = yunetQuality(bitmap, found.box, points)
    if (quality != null) {
      confirmId = -1
      confirmStreak = 0
      emitStatus(quality)
      return
    }
    if (host.mode == "enroll") {
      val pose = yunetPose(points)
      val poseRejection = when (host.enrollStep) {
        "left" -> if (pose < 0.12f) "Turn slightly to your left" else null
        "right" -> if (pose > -0.12f) "Turn slightly to your right" else null
        else -> if (abs(pose) > 0.18f) "Look straight at the camera" else null
      }
      if (poseRejection != null) {
        emitStatus(poseRejection)
        return
      }
    }
    FaceAligner.warp(bitmap, points, alignedBitmap)
    val embedding = FaceEngine.embed(alignedBitmap)
    if (embedding == null) {
      emitStatus("Could not read the face")
      return
    }
    if (host.mode == "enroll") {
      if (capturedStep != host.enrollStep) {
        capturedStep = host.enrollStep
        host.onRecognition(
          mapOf(
            "type" to "sample",
            "step" to host.enrollStep,
            "embedding" to embedding.toList(),
            "dimension" to embedding.size,
            "recognitionModel" to "yunet_sface_v2",
          )
        )
      }
      return
    }
    val ranked = FaceEngine.ranked(embedding)
    val best = ranked.firstOrNull()
    val second = ranked.getOrNull(1)
    if (best == null) {
      confirmId = -1
      confirmStreak = 0
      emitStatus("Face not recognized — try again")
      return
    }
    val margin = if (second == null) Float.NaN else best.similarity - second.similarity
    val outcome = when {
      best.similarity < FaceEngine.threshold -> "UNKNOWN"
      second != null && margin < FaceEngine.minMargin -> "AMBIGUOUS"
      else -> "MATCH"
    }
    if (outcome != "MATCH" || host.paused) {
      confirmId = -1
      confirmStreak = 0
      emitStatus(if (outcome == "AMBIGUOUS") "Two employees are too similar" else "Face not recognized — try again")
      return
    }
    if (best.employeeId == holdEmployee) return
    if (best.employeeId == confirmId) confirmStreak += 1 else {
      confirmId = best.employeeId
      confirmStreak = 1
    }
    if (confirmStreak < 2) {
      emitStatus("Recognizing…")
      return
    }
    holdEmployee = best.employeeId
    val totalMs = (System.nanoTime() - startedAt) / 1_000_000
    host.onRecognition(
      mapOf(
        "type" to "match",
        "outcome" to "MATCH",
        "employeeId" to best.employeeId,
        "name" to best.name,
        "similarity" to best.similarity,
        "secondSimilarity" to (second?.similarity ?: Float.NaN),
        "margin" to margin,
        "threshold" to FaceEngine.threshold,
        "recognitionModel" to "yunet_sface_v2",
        "totalMs" to totalMs,
      )
    )
  }

  private fun yunetPose(points: Array<FloatArray>): Float {
    val eye = DiagnosticGeometry.distance(points[0], points[1])
    if (eye < 1f) return 0f
    val mid = (points[0][0] + points[1][0]) / 2f
    return (points[2][0] - mid) / eye
  }

  private fun yunetQuality(bitmap: Bitmap, box: FloatArray, points: Array<FloatArray>): String? {
    if (box.size < 4 || bitmap.width == 0 || bitmap.height == 0) return "Move closer"
    val widthRatio = box[2] / bitmap.width
    if (widthRatio < 0.18f) return "Move closer"
    val centerX = (box[0] + box[2] / 2f) / bitmap.width - 0.5f
    val centerY = (box[1] + box[3] / 2f) / bitmap.height - 0.5f
    if (abs(centerX) > 0.28f || abs(centerY) > 0.28f) return "Center your face"
    val eye = DiagnosticGeometry.distance(points[0], points[1])
    if (eye < 12f) return "Move closer"
    val roll = Math.toDegrees(atan2((points[1][1] - points[0][1]).toDouble(), (points[1][0] - points[0][0]).toDouble()))
    if (host.mode != "enroll" && abs(roll) > 20.0) return "Keep your face straight"
    val stats = faceStats(bitmap, box)
    if (stats.first < 40f || stats.first > 210f) return "Adjust the light"
    if (stats.second < 12f) return "Hold still"
    return null
  }

  private fun faceStats(bitmap: Bitmap, box: FloatArray): Pair<Float, Float> {
    val left = box[0].toInt().coerceIn(0, bitmap.width - 1)
    val top = box[1].toInt().coerceIn(0, bitmap.height - 1)
    val width = box[2].toInt().coerceAtMost(bitmap.width - left).coerceAtLeast(1)
    val height = box[3].toInt().coerceAtMost(bitmap.height - top).coerceAtLeast(1)
    val grid = 32
    val luma = FloatArray(grid * grid)
    for (gy in 0 until grid) {
      val y = (top + (gy + 0.5f) * height / grid).toInt().coerceIn(0, bitmap.height - 1)
      for (gx in 0 until grid) {
        val x = (left + (gx + 0.5f) * width / grid).toInt().coerceIn(0, bitmap.width - 1)
        val color = bitmap.getPixel(x, y)
        luma[gy * grid + gx] = 0.299f * ((color shr 16) and 0xFF) + 0.587f * ((color shr 8) and 0xFF) + 0.114f * (color and 0xFF)
      }
    }
    var sum = 0f
    for (value in luma) sum += value
    val brightness = sum / luma.size
    var lapSum = 0.0
    var lapSq = 0.0
    var count = 0
    for (y in 1 until grid - 1) {
      for (x in 1 until grid - 1) {
        val index = y * grid + x
        val lap = 4 * luma[index] - luma[index - 1] - luma[index + 1] - luma[index - grid] - luma[index + grid]
        lapSum += lap
        lapSq += lap * lap
        count += 1
      }
    }
    val mean = lapSum / count
    val blur = (lapSq / count - mean * mean).toFloat()
    return brightness to blur
  }

  private fun emitStatus(message: String) {
    if (message == lastStatus) return
    lastStatus = message
    host.onRecognition(mapOf("type" to "status", "message" to message))
  }
}
