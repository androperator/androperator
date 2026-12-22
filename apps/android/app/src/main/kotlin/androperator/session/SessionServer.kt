package androperator.session

import android.graphics.Bitmap
import android.net.LocalServerSocket
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import kotlin.concurrent.thread
import org.json.JSONObject

/**
 * Accepts host connections for the life of the session. Clients come and go: each CLI process
 * attaches with the session token, sends one JSON request per line, and reads log-format lines.
 *
 * @param tokenSha256 hex digest of the token. The host passes only the digest on its command line.
 * @param socketName abstract Unix socket name reached through `adb forward`, or null for a
 * loopback TCP port. DroidSim shares the host network and cannot forward abstract sockets; a full
 * Android device needs the abstract socket because the target app may lack INTERNET permission.
 */
internal class SessionServer(
    private val tokenSha256: String,
    private val socketName: String?,
    private val output: SessionOutput,
    private val execute: (String) -> Unit,
    private val screenshot: () -> Bitmap?,
) {
    private val closed = CountDownLatch(1)

    /** Blocks until a client closes the session. */
    fun serve(onReady: (String) -> Unit) {
        val listener = if (socketName != null) listenLocal(socketName) else listenTcp()
        thread(isDaemon = true, name = "androperator-session-accept") {
            while (closed.count > 0) {
                val connection =
                    try {
                        listener.accept()
                    } catch (_: IOException) {
                        break
                    }
                thread(isDaemon = true, name = "androperator-session-client") { handle(connection) }
            }
        }
        onReady(listener.address)
        closed.await()
        listener.close()
    }

    private fun handle(connection: Connection) {
        val pending = LinkedBlockingQueue<String>()
        val client: (String) -> Unit = { pending.add(it) }
        connection.use {
            try {
                val requests = connection.input.bufferedReader()
                val presented = JSONObject(requests.readLine() ?: return).optString("token")
                if (!MessageDigest.isEqual(sha256(presented).toByteArray(), tokenSha256.toByteArray())) return
                val writer =
                    thread(isDaemon = true, name = "androperator-session-writer") {
                        try {
                            while (true) {
                                connection.output.write(pending.take().toByteArray())
                                connection.output.flush()
                            }
                        } catch (_: IOException) {
                            // The client left. Its reader ends the connection.
                        } catch (_: InterruptedException) {
                            // The connection is closing.
                        }
                    }
                output.attach(client)
                pending.add("I/$TAG: attached\n")
                try {
                    generateSequence { requests.readLine() }.forEach { respond(JSONObject(it), pending::add) }
                } finally {
                    output.detach(client)
                    writer.interrupt()
                }
            } catch (_: IOException) {
                // Abrupt client exit does not end the session.
            } catch (_: org.json.JSONException) {
                // A client that does not speak the protocol is dropped.
            }
        }
    }

    private fun respond(
        request: JSONObject,
        reply: (String) -> Unit,
    ) {
        when (request.optString("type")) {
            "execute" -> execute(request.getString("payload"))
            "screenshot" -> reply("I/$TAG: $SCREENSHOT_PREFIX ${encodeScreenshot().orEmpty()}\n")
            "close" -> closed.countDown()
        }
    }

    private fun sha256(value: String): String =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun encodeScreenshot(): String? {
        val bitmap = screenshot() ?: return null
        val png = ByteArrayOutputStream()
        val encoded = bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
        bitmap.recycle()
        return if (encoded) Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP) else null
    }

    private class Connection(
        val input: InputStream,
        val output: OutputStream,
        private val socket: Closeable,
    ) : Closeable by socket

    private class Listener(
        val address: String,
        val accept: () -> Connection,
        val close: () -> Unit,
    )

    private fun listenLocal(name: String): Listener {
        val server = LocalServerSocket(name)
        return Listener(
            address = "local:$name",
            accept = { server.accept().let { Connection(it.inputStream, it.outputStream, it) } },
            close = server::close,
        )
    }

    private fun listenTcp(): Listener {
        // getLoopbackAddress() can be IPv6 on DroidSim, which the host does not expect.
        val server = ServerSocket(0, BACKLOG, InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
        return Listener(
            address = "tcp:${server.localPort}",
            accept = { server.accept().let { Connection(it.getInputStream(), it.getOutputStream(), it) } },
            close = server::close,
        )
    }

    private companion object {
        const val TAG = "AndroperatorSession"
        const val SCREENSHOT_PREFIX = "[Androperator-Session-Screenshot]"
        const val BACKLOG = 8
    }
}
