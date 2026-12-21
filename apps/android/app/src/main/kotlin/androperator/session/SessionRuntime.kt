package androperator.session

import action.devicepackage.DevicePackageRepository
import action.devicepackage.DevicePackageRepositoryPreset
import android.app.Instrumentation
import android.content.Intent
import android.os.Bundle
import androperator.accessibilityservice.AccessibilityServiceManagerAndroid
import androperator.accessibilityservice.InstrumentationBackend
import androperator.di.Factory
import androperator.di.FactoryAndroid
import androperator.di.module.AllModules
import androperator.operator.agent.AgentCommandExecutor
import androperator.operator.agent.AgentCommandParser
import androperator.operator.agent.buildRejectedCommandLine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.koin.android.ext.koin.androidContext
import org.koin.core.context.GlobalContext
import org.koin.dsl.module
import timber.log.Timber

/**
 * Runs the Operator's command executor inside another app's instrumented process.
 *
 * The session bootstrap (`apps/session-bootstrap/`) loads this APK in an isolated class loader and
 * calls [run] reflectively, so only framework types may appear in its signature. Nothing here can
 * use the Operator's own resources or manifest components: neither is installed for the target app.
 */
class SessionRuntime {
    fun run(
        instrumentation: Instrumentation,
        arguments: Bundle,
    ) {
        val tokenSha256 = requireNotNull(arguments.getString("tokenSha256")) { "tokenSha256 is required" }
        val context = SessionContext(instrumentation.targetContext)
        val output = SessionOutput()
        Timber.plant(Timber.DebugTree(), SessionLogTree(output))
        Factory.multiProcessAllowed = false
        FactoryAndroid.useMemorySettings = true
        val koin =
            GlobalContext
                .startKoin {
                    androidContext(context)
                    modules(AllModules)
                    modules(sessionOverrides)
                }.koin

        val uiAutomation = instrumentation.uiAutomation
        koin.get<AccessibilityServiceManagerAndroid>().sessionBackend = InstrumentationBackend(uiAutomation, context)
        launchTarget(instrumentation, arguments.getString("activity"))

        val parser = koin.get<AgentCommandParser>()
        val executor = koin.get<AgentCommandExecutor>()
        val commands = CoroutineScope(SupervisorJob() + Dispatchers.Main)
        val server =
            SessionServer(
                tokenSha256 = tokenSha256,
                socketName = arguments.getString("socket"),
                output = output,
                execute = { payload ->
                    parser
                        .parse(payload)
                        .onSuccess { command -> commands.launch { executor.execute(command) } }
                        .onFailure { error -> output.publish("I", TAG, buildRejectedCommandLine(payload, error) ?: "Rejected command payload") }
                },
                screenshot = { uiAutomation.takeScreenshot() },
            )
        server.serve { address ->
            instrumentation.sendStatus(0, Bundle().apply { putString("androperatorSession", address) })
        }
    }

    private fun launchTarget(
        instrumentation: Instrumentation,
        activity: String?,
    ) {
        val target = instrumentation.targetContext
        val intent =
            if (activity != null) {
                Intent(Intent.ACTION_MAIN).setClassName(target.packageName, activity)
            } else {
                checkNotNull(target.packageManager.getLaunchIntentForPackage(target.packageName)) {
                    "${target.packageName} has no launcher activity. Pass --activity."
                }
            }
        target.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    }

    // Agent commands never list the device's apps, and DroidSim crashes the eager enumeration.
    private val sessionOverrides =
        module {
            single<DevicePackageRepository> { DevicePackageRepositoryPreset() }
        }

    private companion object {
        const val TAG = "AndroperatorSession"
    }
}
