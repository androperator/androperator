package androperator.accessibilityservice

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.app.UiAutomation
import android.content.Context
import android.graphics.Path
import android.graphics.PathMeasure
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/**
 * [UiAutomationBackend] for an instrumentation session. [UiAutomation] has no gesture dispatch, so
 * single-stroke gestures are replayed as injected touch events. A continuing stroke keeps the
 * pointer down until a later stroke ends it, matching accessibility gesture continuation.
 */
class InstrumentationBackend(
    private val uiAutomation: UiAutomation,
    override val context: Context,
) : UiAutomationBackend {
    private val gestureHandler = Handler(HandlerThread("androperator-gesture").apply { start() }.looper)

    /** Down time of the pointer held by a continuing stroke. Confined to [gestureHandler]. */
    private var heldSince: Long? = null

    init {
        // Match the installed service's view of the tree, including resource ids and other windows.
        uiAutomation.serviceInfo =
            uiAutomation.serviceInfo?.apply {
                flags = flags or
                    AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                    AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS or
                    AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
            }
    }

    override val rootInActiveWindow: AccessibilityNodeInfo?
        get() {
            discardCachedNodes()
            return uiAutomation.rootInActiveWindow
        }

    override val windows: List<AccessibilityWindowInfo>?
        get() {
            discardCachedNodes()
            return uiAutomation.windows
        }

    override fun performGlobalAction(action: Int): Boolean = uiAutomation.performGlobalAction(action)

    override fun dispatchGesture(
        gesture: GestureDescription,
        callback: AccessibilityService.GestureResultCallback?,
        handler: Handler?,
    ): Boolean {
        if (gesture.strokeCount != 1) return false
        val stroke = gesture.getStroke(0)
        val callbackHandler = handler ?: Handler(Looper.getMainLooper())
        return gestureHandler.post {
            val completed =
                try {
                    play(stroke)
                } catch (_: RuntimeException) {
                    false
                }
            callbackHandler.post {
                if (completed) callback?.onCompleted(gesture) else callback?.onCancelled(gesture)
            }
        }
    }

    // DroidSim serves a tree one action behind unless the client cache is dropped before each read.
    private fun discardCachedNodes() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) uiAutomation.clearCache()
    }

    private fun play(stroke: GestureDescription.StrokeDescription): Boolean {
        val points = StrokePoints(stroke.path)
        val start = SystemClock.uptimeMillis() + stroke.startTime
        sleepUntil(start)
        val downTime =
            heldSince ?: start.also {
                if (!inject(it, it, MotionEvent.ACTION_DOWN, points.at(0f))) return false
            }
        heldSince = downTime

        if (points.moves) {
            val steps = (stroke.duration / FRAME_MS).coerceAtLeast(1)
            for (step in 1..steps) {
                val fraction = step.toFloat() / steps
                val eventTime = start + (stroke.duration * fraction).toLong()
                sleepUntil(eventTime)
                if (!inject(downTime, eventTime, MotionEvent.ACTION_MOVE, points.at(fraction))) {
                    return abandon(downTime, points.at(fraction))
                }
            }
        } else {
            sleepUntil(start + stroke.duration)
        }

        if (stroke.isContinuing()) return true
        heldSince = null
        return inject(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, points.at(1f))
    }

    private fun abandon(
        downTime: Long,
        point: FloatArray,
    ): Boolean {
        heldSince = null
        inject(downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_CANCEL, point)
        return false
    }

    private fun inject(
        downTime: Long,
        eventTime: Long,
        action: Int,
        point: FloatArray,
    ): Boolean {
        val event = MotionEvent.obtain(downTime, eventTime, action, point[0], point[1], 0)
        event.source = InputDevice.SOURCE_TOUCHSCREEN
        return try {
            uiAutomation.injectInputEvent(event, true)
        } finally {
            event.recycle()
        }
    }

    private fun GestureDescription.StrokeDescription.isContinuing(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && willContinue()

    private fun sleepUntil(uptimeMs: Long) {
        val remaining = uptimeMs - SystemClock.uptimeMillis()
        if (remaining > 0) SystemClock.sleep(remaining)
    }

    private class StrokePoints(
        path: Path,
    ) {
        private val measure = PathMeasure(path, false)
        val moves: Boolean = measure.length > 0f

        // PathMeasure reports nothing for a bare moveTo, so extend a copy to recover its start.
        private val origin =
            FloatArray(2).also {
                PathMeasure(Path(path).apply { lineTo(-1f, -1f) }, false).getPosTan(0f, it, null)
            }

        fun at(fraction: Float): FloatArray =
            if (!moves) {
                origin
            } else {
                FloatArray(2).also { measure.getPosTan(measure.length * fraction, it, null) }
            }
    }

    private companion object {
        const val FRAME_MS = 16L
    }
}
