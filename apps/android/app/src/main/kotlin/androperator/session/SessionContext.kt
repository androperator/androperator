package androperator.session

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import java.io.File

/** Target app context that keeps Operator state out of the target's own preferences and files. */
internal class SessionContext(
    target: Context,
) : ContextWrapper(target) {
    override fun getApplicationContext(): Context = this

    override fun createDeviceProtectedStorageContext(): Context = this

    override fun getSharedPreferences(
        name: String?,
        mode: Int,
    ): SharedPreferences = super.getSharedPreferences("androperator-session-$name", mode)

    override fun getFilesDir(): File = File(super.getCodeCacheDir(), "androperator-session").apply { mkdirs() }
}
