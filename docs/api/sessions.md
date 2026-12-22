# App Sessions

## Purpose

Control one app you build and sign without installing the Operator or enabling an
accessibility service. A session runs Androperator inside your app's process and
reads and controls the screen through Android's `UiAutomation` API, the one that
UIAutomator tests use. Commands and results stay the same.

## When to use one

| | Installed Operator | App session |
| --- | --- | --- |
| Setup | [Install the Operator](../setup.md) and grant accessibility once | `androperator session open <package>` for each run of your app |
| Apps | Any app | One app whose signing key you hold |
| Targets | Devices and emulators | Devices, emulators and [DroidSim](#droidsim) |
| App crash | Not reported | [Exception and stack trace](#when-the-app-crashes) |
| Commands | All | All except [these](#what-does-not-work) |

Use the installed Operator by default. Use a session when you develop the app and
want its crash reasons, cannot enable an accessibility service, or use DroidSim,
where a session is the only option.

## Sources

- Commands: `apps/node/src/cli/registry.ts`, `apps/node/src/cli/commands/session.ts`
- Lifecycle: `apps/node/src/domain/session/lifecycle.ts`
- Unsupported actions: `apps/node/src/domain/session/sessionSupport.ts`
- On-device runtime: `apps/android/app/src/main/kotlin/androperator/session/`

## Usage

Install your app first, then:

```bash
androperator session open com.example.app --device <device_serial>
androperator snapshot --device <device_serial>
androperator click --text "Increment" --device <device_serial>
androperator session close --device <device_serial>
```

While a session is open, ordinary commands for that device use it. Their flags,
selectors and [result envelopes](overview.md#result-envelope) do not change.
The daemon, [HTTP server](serve.md) and [MCP server](mcp.md) use the open session too,
but only the CLI can open or close one.
There is no fallback to the installed Operator if the session stops responding.

`session open` builds and signs a small runner APK, installs it beside your app
and restarts your app. `session close` stops the app and uninstalls the runner.
Your app needs no Gradle changes or Androperator dependency.

## Requirements

- An installed app whose signing key you hold. Android rejects a runner signed
  with another key. DroidSim did not enforce this when tested.
- Android SDK build-tools and a platform, found through `ANDROID_HOME` or
  `ANDROID_SDK_ROOT`.
- An Operator APK on the host. Run `androperator operator download`, or pass
  `--operator-apk`. It does not need to be installed on the device.

## Options for `session open`

| Argument | Meaning |
| --- | --- |
| `<package>` | Required. Installed app to control. `--app <package>` also works. |
| `--activity <class>` | Activity to launch. Default: the app's launcher activity. |
| `--keystore <path>` | Keystore that signed the app. Default: `~/.android/debug.keystore`. |
| `--key-alias <alias>` | Needed when the keystore holds several keys. |
| `--operator-apk <path>` | Operator APK to run. Default: the downloaded APK for `--operator-package`. |
| `--timeout <ms>` | Time allowed for the runner to start. Default: `30000`. |

The keystore password is `android` unless
`ANDROPERATOR_SESSION_KEYSTORE_PASSWORD` is set.

## Responses

`session open` and `session close` return:

```json
{
  "ok": true,
  "session": {
    "deviceId": "127.0.0.1:5570",
    "app": "com.example.app",
    "runnerPackage": "com.androperator.session.com.example.app",
    "droidSim": true,
    "openedAt": "2026-01-01T00:00:00.000Z"
  }
}
```

`session status` adds `responding`. It is `false` when the app has crashed or
been stopped. Failures use the [session error codes](errors.md#session-failures)
and exit with code 1.

## When the app crashes

The next command, or the one in progress, fails with `SESSION_NOT_RUNNING`. Its
message names the exception and its root cause. `session status` then exits 0 and
returns the stack trace:

```json
{
  "ok": true,
  "session": {
    "deviceId": "emulator-5554",
    "app": "com.example.app",
    "runnerPackage": "com.androperator.session.com.example.app",
    "droidSim": false,
    "openedAt": "2026-01-01T00:00:00.000Z",
    "responding": false,
    "crash": {
      "reason": "java.lang.IllegalStateException: No account (caused by java.io.IOException: disk)",
      "stackTrace": "java.lang.IllegalStateException: No account\n\tat com.example.Main..."
    }
  }
}
```

Read it before closing the session, because `session close` discards it. Then close
the session and open it again.

- If the app crashes before the session is ready, `session open` fails with
  `SESSION_OPEN_FAILED` and returns the same object as `details.crash`.
- `stackTrace` is absent when Android reports only that the process ended, for
  example after a force-stop or a native crash. The middle of a trace longer than
  16,000 characters is removed.
- A crash handler in your app that does not call the previous handler also prevents
  the stack trace.
- On DroidSim, an exception thrown directly inside a click handler does not end the
  app. The click fails with `ACTION_FAILED` and the exception's message.

## What does not work

These return `SESSION_ACTION_UNSUPPORTED` before anything is dispatched:

- toasts, on-screen logs, recording, notifications, media controls and wallpaper
- device-specific buttons
- `close` on the app under test
- `press home` and `press recents` on DroidSim, which has no launcher

`open` finds only apps that the app under test is allowed to see. It can always
open the app under test itself.

On a full device, other accessibility services, including the installed Operator,
can be suspended while a session is open.

## DroidSim

DroidSim runs one app and cannot host the Operator, so it always needs a session.
Without one, commands and `doctor` return `SESSION_REQUIRED` with the command to run.
Once a session is open, scripts can share every step and change only `--device`.

DroidSim is experimental, and Android CLI hides it behind an environment variable.
This starts an instance that ADB sees as `127.0.0.1:5570`:

```bash
ANDROID_CLI_APKSIM=1 android apksim -- adbd --port 5570 --instance dev --headless
```

Then install your app with `adb -s 127.0.0.1:5570 install <app.apk>`.
Use a full emulator or device to test the launcher role, system screens or
interaction with other apps.

Some Android calls fail on DroidSim with or without a session. For example,
`UserManager.getUserProfiles()` always throws a `NullPointerException`. An app that
lists installed apps for every profile can use only `Process.myUserHandle()` when
`Build.HARDWARE` is `droidsim`. Do not fall back on every failure: on a phone that
could hide work profile apps. If your app stops at an error screen, run it without a
session first to tell an app problem from a session problem.

## Related pages

- [Devices](devices.md)
- [Errors](errors.md)
- [Environment variables](environment.md)
