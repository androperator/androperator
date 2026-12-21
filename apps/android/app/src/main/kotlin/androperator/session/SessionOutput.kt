package androperator.session

import java.util.concurrent.CopyOnWriteArraySet
import timber.log.Timber

/**
 * Fans log lines out to every attached client. This replaces logcat, which DroidSim does not
 * serve, using logcat's brief format so the host reads both transports with one parser.
 */
internal class SessionOutput {
    private val clients = CopyOnWriteArraySet<(String) -> Unit>()

    fun attach(client: (String) -> Unit) {
        clients.add(client)
    }

    fun detach(client: (String) -> Unit) {
        clients.remove(client)
    }

    fun publish(
        level: String,
        tag: String,
        message: String,
    ) {
        if (clients.isEmpty()) return
        val block = message.lineSequence().joinToString("") { "$level/$tag: $it\n" }
        clients.forEach { it(block) }
    }
}

internal class SessionLogTree(
    private val output: SessionOutput,
) : Timber.DebugTree() {
    override fun log(
        priority: Int,
        tag: String?,
        message: String,
        t: Throwable?,
    ) {
        output.publish(LEVELS.getOrElse(priority) { "I" }, tag ?: "Androperator", message)
    }

    private companion object {
        /** Indexed by [android.util.Log] priority. */
        val LEVELS = listOf("V", "V", "V", "D", "I", "W", "E", "F")
    }
}
