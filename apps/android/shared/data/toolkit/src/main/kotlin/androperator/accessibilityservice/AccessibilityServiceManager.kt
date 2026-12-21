package androperator.accessibilityservice

import action.coroutine.flow.mapDistinct
import android.accessibilityservice.AccessibilityService
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow

interface AccessibilityServiceManager {
    val isRunning: Flow<Boolean>
}

class AccessibilityServiceManagerAndroid :
    AccessibilityServiceManager,
    TextInputConnectionSource {
    val currentAccessibilityServiceFlow: MutableStateFlow<AccessibilityService?> = MutableStateFlow(null)

    /** Set only inside an instrumentation session, where no accessibility service exists. */
    @Volatile
    var sessionBackend: UiAutomationBackend? = null

    override val isRunning: Flow<Boolean>
        get() = mapDistinct(currentAccessibilityServiceFlow) { it != null }

    override fun currentSession(): TextInputSession? =
        currentAccessibilityServiceFlow.value?.currentTextInputSession()

    fun setCurrentAccessibilityService(
        service: AccessibilityService,
        set: Boolean,
    ) {
        if (set) {
            currentAccessibilityServiceFlow.value = service
        } else {
            if (currentAccessibilityServiceFlow.value == service) {
                currentAccessibilityServiceFlow.value = null
            }
        }
    }
}

val AccessibilityServiceManager.currentAccessibilityService: AccessibilityService?
    get() = (this as? AccessibilityServiceManagerAndroid)?.currentAccessibilityServiceFlow?.value

val AccessibilityServiceManager.currentUiAutomationBackend: UiAutomationBackend?
    get() =
        (this as? AccessibilityServiceManagerAndroid)?.sessionBackend
            ?: currentAccessibilityService?.let(::AccessibilityServiceBackend)
