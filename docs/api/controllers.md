# Controllers

## Purpose

A controller is what reads the screen and performs actions on a device. Each device
uses one of two:

| | `operator` (default) | `uiautomator` |
| --- | --- | --- |
| How it works | The installed Operator app and its accessibility service | Android's `UiAutomation` API, the one that UIAutomator tests use, run inside your app's process |
| Setup | [Install the Operator](../setup.md) and grant accessibility once | `androperator controller use uiautomator <package>` for each run of your app |
| Apps | Any app | One app whose signing key you hold |
| Targets | Devices and emulators | Devices, emulators and [DroidSim](#droidsim) |
| App crash | Not reported | [Exception and stack trace](#when-the-app-crashes) |
| Commands | All | All except [these](#what-uiautomator-cannot-do) |

Use `operator` unless you develop the app and want its crash reasons, cannot enable
an accessibility service, or use DroidSim, where `uiautomator` is the only option.

## Sources

- Commands: `apps/node/src/cli/registry.ts`, `apps/node/src/cli/commands/controller.ts`
- Lifecycle: `apps/node/src/domain/controller/lifecycle.ts`
- Unsupported actions: `apps/node/src/domain/controller/actionSupport.ts`
- On-device runtime: `apps/android/app/src/main/kotlin/androperator/session/`

## Usage

Install your app first, then:

```bash
androperator controller use uiautomator com.example.app --device <device_serial>
androperator snapshot --device <device_serial>
androperator click --text "Increment" --device <device_serial>
androperator controller use operator --device <device_serial>
```

The choice applies to that device until you change it. Other commands keep the same
flags, selectors and [result envelopes](overview.md#result-envelope), and each result
names the controller used in `controller`. The MCP `read` tool is the exception: on success
it returns only the text. The daemon, [HTTP server](serve.md) and
[MCP server](mcp.md) follow the choice too, but only the CLI can change it.

A command never switches controllers by itself. If `uiautomator` stops responding,
commands fail until you choose a controller again.

- `controller use uiautomator` builds and signs a small runner APK, installs it
  beside your app and restarts your app. Run it again after a crash, or to switch to
  another app. If it fails after stopping a previous runner, the device is back on
  `operator`.
- `controller use operator` stops the app that `uiautomator` was controlling and
  uninstalls the runner. It changes nothing when `operator` is already in use.
- `controller status` reports the current controller.

Your app needs no Gradle changes or Androperator dependency.

## Requirements for `uiautomator`

- An installed app whose signing key you hold. Android rejects a runner signed
  with another key. DroidSim did not enforce this when tested.
- Android SDK build-tools and a platform, found through `ANDROID_HOME` or
  `ANDROID_SDK_ROOT`.
- An Operator APK on the host. Run `androperator operator download`, or pass
  `--operator-apk`. It does not need to be installed on the device.

## Options for `controller use uiautomator`

| Argument | Meaning |
| --- | --- |
| `<package>` | Required. Installed app to control. `--app <package>` also works. |
| `--activity <class>` | Activity to launch. Default: the app's launcher activity. |
| `--keystore <path>` | Keystore that signed the app. Default: `~/.android/debug.keystore`. |
| `--key-alias <alias>` | Needed when the keystore holds several keys. |
| `--operator-apk <path>` | Operator APK to run. Default: the downloaded APK for `--operator-package`. |
| `--timeout <ms>` | Time allowed for the controller to start. Default: `30000`. |

The keystore password is `android` unless
`ANDROPERATOR_CONTROLLER_KEYSTORE_PASSWORD` is set.

## Responses

`controller use uiautomator` returns:

```json
{
  "ok": true,
  "deviceId": "127.0.0.1:5570",
  "controller": "uiautomator",
  "app": "com.example.app",
  "runnerPackage": "com.androperator.session.com.example.app",
  "droidSim": true,
  "startedAt": "2026-01-01T00:00:00.000Z"
}
```

`controller status` adds `responding`. It is `false` when the app has crashed or
been stopped.

With `operator` in use, `controller status` and `controller use operator` return:

```json
{
  "ok": true,
  "deviceId": "emulator-5554",
  "controller": "operator",
  "operatorPackage": "com.androperator.operator"
}
```

- `problem`, with `code` and `message`, appears when the Operator is not installed or
  cannot be used on this target. Its absence does not prove that accessibility is on;
  run [`doctor`](doctor.md) for that.
- `stoppedApp` appears when `controller use operator` stopped an app.

Failures use the [controller error codes](errors.md#controller-failures) and exit
with code 1.

## When the app crashes

This needs the `uiautomator` controller. The next command, or the one in progress,
fails with `CONTROLLER_NOT_RUNNING`. Its message names the exception and its root
cause. `controller status` then exits 0 and returns the stack trace:

```json
{
  "ok": true,
  "deviceId": "emulator-5554",
  "controller": "uiautomator",
  "app": "com.example.app",
  "runnerPackage": "com.androperator.session.com.example.app",
  "droidSim": false,
  "startedAt": "2026-01-01T00:00:00.000Z",
  "responding": false,
  "crash": {
    "reason": "java.lang.IllegalStateException: No account (caused by java.io.IOException: disk)",
    "stackTrace": "java.lang.IllegalStateException: No account\n\tat com.example.Main..."
  }
}
```

Read it first, because the next `controller use` discards it. Then run
`controller use uiautomator <package>` again to restart the app and continue.

- If the app crashes before the controller is ready, `controller use uiautomator`
  fails with `CONTROLLER_START_FAILED` and returns the same object as `details.crash`.
- `stackTrace` is absent when Android reports only that the process ended, for
  example after a force-stop or a native crash. The middle of a trace longer than
  16,000 characters is removed.
- A crash handler in your app that does not call the previous handler also prevents
  the stack trace.
- On DroidSim, an exception thrown directly inside a click handler does not end the
  app. The click fails with `ACTION_FAILED` and the exception's message.

## What `uiautomator` cannot do

These return `CONTROLLER_ACTION_UNSUPPORTED` before anything is dispatched:

- toasts, on-screen logs, recording, notifications, media controls and wallpaper
- device-specific buttons
- `close` on the app under test
- `press home` and `press recents` on DroidSim, which has no launcher

`open` finds only apps that the app under test is allowed to see. It can always
open the app under test itself.

On a full device, other accessibility services, including the installed Operator,
can be suspended while `uiautomator` is in use.

## DroidSim

DroidSim runs one app and cannot host the Operator, so it always needs `uiautomator`.
Until you choose it, commands and `doctor` return `CONTROLLER_REQUIRED` with the
command to run. After that, scripts can share every step and change only `--device`.

DroidSim is experimental, and Android CLI hides it behind an environment variable.
This starts an instance that ADB sees as `127.0.0.1:5570`:

```bash
ANDROID_CLI_APKSIM=1 android apksim -- adbd --port 5570 --instance dev --headless
```

Then install your app with `adb -s 127.0.0.1:5570 install <app.apk>`.
Use a full emulator or device to test the launcher role, system screens or
interaction with other apps.

Some Android calls fail on DroidSim with or without Androperator. For example,
`UserManager.getUserProfiles()` always throws a `NullPointerException`. An app that
lists installed apps for every profile can use only `Process.myUserHandle()` when
`Build.HARDWARE` is `droidsim`. Do not fall back on every failure: on a phone that
could hide work profile apps. If your app stops at an error screen, start it without
Androperator first to tell an app problem from a controller problem.

## Related pages

- [Devices](devices.md)
- [Errors](errors.md)
- [Environment variables](environment.md)
