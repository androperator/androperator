package androperator.session

import action.devicepackage.DevicePackageRepository
import action.devicepackage.model.DeviceApp
import action.system.model.ComponentKey
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf

/**
 * Finds launchable apps for `open_app` with one query per request.
 *
 * The Operator's own repository enumerates user profiles as soon as it is created, which crashes on
 * DroidSim. Results are limited to the apps that the target app is allowed to see.
 */
internal class SessionPackageRepository(
    private val context: Context,
) : DevicePackageRepository {
    override val onDeviceAppsChanged: Flow<Int> = emptyFlow()

    override val allUserFacingDeviceApps: Flow<List<DeviceApp>?> =
        flow {
            val packageManager = context.packageManager
            val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            emit(
                packageManager.queryIntentActivities(launcherIntent, 0).map { resolved ->
                    val activity = resolved.activityInfo
                    DeviceApp(
                        componentKey = ComponentKey(applicationId = activity.packageName, className = activity.name),
                        label = resolved.loadLabel(packageManager).toString(),
                        canBeUninstalled = activity.applicationInfo.flags and ApplicationInfo.FLAG_SYSTEM == 0,
                    )
                },
            )
        }

    override val launcherApplicationIds: Flow<List<String>?> = flowOf(emptyList())

    override val setWallpaperApp: Flow<DeviceApp?> = flowOf(null)
}
