package androperator.session;

import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.util.Log;
import dalvik.system.DexClassLoader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.InvocationTargetException;
import org.json.JSONObject;

/**
 * Instrumentation entry point for "androperator controller use uiautomator".
 *
 * Android puts an instrumentation APK ahead of the target app on one shared class path, so any
 * library packaged here would replace the target's own copy. This class therefore depends on the
 * framework alone and loads the Operator APK, carried as an asset, in a separate class loader.
 */
public final class SessionBootstrap extends Instrumentation {
    private static final String PAYLOAD = "operator.apk";
    private static final int MAX_TRACE = 16_000;
    private Bundle arguments;

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        this.arguments = arguments;
        reportCrashes();
        start();
    }

    /** "am instrument" says only that the process crashed, and DroidSim has no logcat, so send the reason. */
    private void reportCrashes() {
        Thread.UncaughtExceptionHandler platform = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try {
                StringWriter trace = new StringWriter();
                error.printStackTrace(new PrintWriter(trace, true));
                Bundle status = new Bundle();
                // Quoted onto one line: "am instrument -r" output is parsed by line.
                status.putString("androperatorSessionCrash", JSONObject.quote(shorten(trace.toString())));
                sendStatus(0, status);
            } catch (Throwable ignored) {
                // Reporting must never replace the crash itself.
            } finally {
                if (platform != null) platform.uncaughtException(thread, error);
            }
        });
    }

    /** Keeps the exception at the top and the root cause at the bottom of a very long trace. */
    private static String shorten(String trace) {
        int half = MAX_TRACE / 2;
        if (trace.length() <= MAX_TRACE) return trace;
        return trace.substring(0, half) + "\n...\n" + trace.substring(trace.length() - half);
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        int code = 1;
        File payload = new File(getTargetContext().getCodeCacheDir(), "androperator-session.apk");
        try {
            copyPayload(payload);
            // The boot loader as parent hides the target app's classes from the Operator.
            ClassLoader isolated =
                new DexClassLoader(payload.getPath(), null, null, Context.class.getClassLoader());
            Class<?> runtime = Class.forName("androperator.session.SessionRuntime", true, isolated);
            Thread.currentThread().setContextClassLoader(isolated);
            runtime.getMethod("run", Instrumentation.class, Bundle.class)
                .invoke(runtime.getConstructor().newInstance(), this, arguments);
            code = 0;
        } catch (Throwable error) {
            Throwable cause = error instanceof InvocationTargetException ? error.getCause() : error;
            Log.e("AndroperatorSession", "Session failed", cause);
            // One line: "am instrument -r" output is parsed by line.
            result.putString("androperatorSessionError", String.valueOf(cause).replace('\n', ' '));
        } finally {
            payload.delete();
        }
        finish(code, result);
    }

    private void copyPayload(File destination) throws Exception {
        destination.delete();
        try (InputStream input = getContext().getAssets().open(PAYLOAD);
            OutputStream output = new FileOutputStream(destination)) {
            byte[] buffer = new byte[1 << 16];
            for (int count; (count = input.read(buffer)) > 0; ) output.write(buffer, 0, count);
        }
        // Android 14 refuses to load dynamic code from a writable file.
        if (!destination.setReadOnly()) throw new IllegalStateException("Cannot protect " + destination);
    }
}
