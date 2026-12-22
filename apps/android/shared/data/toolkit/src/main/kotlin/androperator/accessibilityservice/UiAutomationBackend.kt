package androperator.accessibilityservice

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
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
    override val rootInActiveWindow: AccessibilityNodeInfo? get() = service.rootInActiveWindow
    override val windows: List<AccessibilityWindowInfo>? get() = service.windows

    override fun performGlobalAction(action: Int): Boolean = service.performGlobalAction(action)

    override fun dispatchGesture(
        gesture: GestureDescription,
        callback: AccessibilityService.GestureResultCallback?,
        handler: Handler?,
    ): Boolean = service.dispatchGesture(gesture, callback, handler)
}
