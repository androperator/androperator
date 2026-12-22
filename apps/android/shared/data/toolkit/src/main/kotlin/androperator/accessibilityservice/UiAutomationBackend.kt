package androperator.accessibilityservice

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.os.Build
import android.os.Handler
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/**
 * The window, node, gesture and global-action surface the tree and action layers need from a
 * UI automation source. The installed [AccessibilityService] is the only implementation today;
 * the interface keeps those layers from depending on that concrete type.
 */
interface UiAutomationBackend {
    /** Context for display and window metrics. */
    val context: Context
    val rootInActiveWindow: AccessibilityNodeInfo?
    val windows: List<AccessibilityWindowInfo>?

    fun performGlobalAction(action: Int): Boolean

    /** Same contract as [AccessibilityService.dispatchGesture]: returns whether the gesture was accepted. */
    fun dispatchGesture(
        gesture: GestureDescription,
        callback: AccessibilityService.GestureResultCallback?,
        handler: Handler?,
    ): Boolean
}

class AccessibilityServiceBackend(
    val service: AccessibilityService,
) : UiAutomationBackend {
    override val context: Context get() = service
    override val rootInActiveWindow: AccessibilityNodeInfo?
        get() {
            discardCachedNodes()
            return service.rootInActiveWindow
        }

    override val windows: List<AccessibilityWindowInfo>?
        get() {
            discardCachedNodes()
            return service.windows
        }

    override fun performGlobalAction(action: Int): Boolean = service.performGlobalAction(action)

    override fun dispatchGesture(
        gesture: GestureDescription,
        callback: AccessibilityService.GestureResultCallback?,
        handler: Handler?,
    ): Boolean = service.dispatchGesture(gesture, callback, handler)

    // Android updates cached nodes from events, which can lag: a read after a click returned the text from
    // before it on an API 37 phone. There is no public way to clear the cache before API 33.
    private fun discardCachedNodes() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) service.clearCache()
    }
}
