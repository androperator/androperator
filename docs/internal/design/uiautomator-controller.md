# uiautomator controller: preflight and outcome

Status: implemented as `controller use uiautomator`. See
[controllers](../../api/controllers.md) for the public contract and
[section 6](#6-outcome) for what was built. Sections 1 to 5 record the preflight
as written before implementation.
Evidence was gathered with DroidSim `0.1.0-bazel` (Android CLI `1.1.17205650`,
reached with `ANDROID_CLI_APKSIM=1 android apksim --`) and a leased full
Android emulator (API 35 phone) as the control. See [change evaluation lessons](change-evaluation.md).

## 1. Benefit

Agents and developers could run Androperator's snapshot, click and wait against
a development build on DroidSim, a lightweight single-app simulator, with the
same Node API and CLI. Existing callers keep their commands, selectors and
`[Androperator-Result]` envelope. The backend is chosen when a session opens.

```bash
androperator session open --target droidsim --app <app.apk>   # proposed, not implemented
androperator snapshot --session <session_id>
androperator click --text "Increment" --session <session_id>
androperator session close --session <session_id>
```

Fit: development-loop checks of one app the caller builds. Not a replacement
for full Android when a task needs the launcher role, system UI, other
installed apps, native wallpaper effects or physical-device behavior.

## 2. Caller burden

- The caller builds the app. Androperator would supply the runner APK and the
  session lifecycle.
- The runner must carry the target app's signing key and declare the app as its
  instrumentation target. Debug builds share the debug key, so the default
  case needs no caller work. Other keys need the caller to supply a keystore.
  Re-signing app and runner with an Androperator-owned key is an untested idea.
- Third-party apps are out of scope for this mode.
- Initial commands: snapshot, selector click, wait. Recording, key callbacks
  and input-method callbacks depend on the installed service and are not
  covered.

## 3. Evidence

Measured (all with a small controlled Compose app and a plain-Java
`Instrumentation` using the framework `UiAutomation`, no libraries):

| Question | DroidSim | Full emulator (control) |
| --- | --- | --- |
| `am instrument` accepted over the DroidSim adb endpoint | yes | yes |
| `getUiAutomation()`, window and node tree readable | yes, Compose tree visible | yes |
| Find a button by label, click, observe new label | pass | pass |
| Runner in its own package, separate from the target | fails: the target app is stopped and the runner sees an empty display; launching the target reports "resolved to different process" | works |
| Runner declared with the target as `targetPackage`, same signing key | pass | pass |
| Long-lived session, eight commands, three pipelined, correlated ids | pass, 0.24 to 0.31 s total, ready signal about 1.1 to 1.9 s | pass over a unix socket, 0.29 s total, ready signal 2.2 to 3.0 s, including click and wait on the Compose app |
| Clean quit, second session on the same instance | pass, exit code 0, no leftover process or listener | pass, two sessions in a row, exit code 0 |
| Client disconnects without `quit` | runner ends, exit code 1, no leftovers | same: exit code 1, runner ends |

Command channel findings:

- DroidSim runs one process per app. Instrumentation must therefore share the
  target's package, not sit beside it.
- A loopback TCP `ServerSocket` opened by the runner is a real host socket on
  DroidSim, reachable directly with no `adb forward`. Bind `127.0.0.1`
  explicitly: `InetAddress.getLoopbackAddress()` returned `::1` there.
- The readiness signal and output channel is `sendStatus` streamed by
  `am instrument -w -r`, which carried the announced port.
- On a full emulator the instrumentation runs with the target's permissions.
  A TCP socket failed with `EPERM` because the target lacked `INTERNET`. A
  unix-domain `LocalServerSocket` reached through
  `adb forward tcp:<port> localabstract:<name>` worked with no permission.
- On DroidSim an `adb forward` to a `localabstract` socket was accepted but
  returned no data. TCP loopback is the DroidSim channel; the unix socket is
  the emulator channel. Transports are per-backend implementation detail.

Not measured or not established:

- Whether DroidSim enforces the signing-key match. Android does.
- Screenshot, text entry, swipe and global navigation through `UiAutomation`.
- Any performance, memory or frame-timing difference. These are separate
  questions and nothing here supports a performance claim.
- Behavior of a launcher app on DroidSim beyond startup. A trace of a launcher
  build showed the package and widget services answering, and the launcher
  apps, role and wallpaper-colour services returning defaults.

## 4. Smallest next experiment and refactor

Behavior-neutral seams first, each its own change with existing tests
unchanged:

1. Android: an interface for "active window tree, node action, global action"
   under `UiTreeInspectorAndroid`, `UiTreeManagerAndroid` and
   `UiGlobalActionDispatcher`, with the accessibility service as the first
   implementation.
2. Node: an interface for "deliver a command, read the correlated result"
   over `adapters/android-bridge/` (`broadcastAgentCommand.ts`,
   `logcatResultReader.ts`), with broadcast plus logcat as the first
   implementation.

Then the backend: runner APK, DroidSim transport, session open and close, a
capability report that returns a structured error for unsupported commands,
and a DroidSim variant of the readiness checks.

## 5. Decision rule

Proceed to the backend when both seams land with no behavior change, then
require all of the following before merging the backend:

- A conformance-app scenario (snapshot, click, wait for changed text) passes
  end to end through the ordinary CLI on DroidSim and on a full emulator.
- Five or more correlated commands in one session, plus clean quit and a
  second session, pass repeatedly with no leaked process or listener.
- The target is a debug-signed build with the runner signed to match, with no
  manual signing step for the caller.

Stop or narrow if the runner cannot be produced and signed without caller
effort, if DroidSim changes break the `am instrument` or in-process behavior
above, or if unsupported commands cannot be reported honestly.

Making instrumentation the preferred backend on full Android is a separate
decision. It needs a comparable physical-device baseline, whole-workflow
timing, and parity for the commands those sessions use.

## 6. Outcome

The interface changed from the proposal. The choice belongs to a device, not to a
`--session` id, so existing commands need no new flag. The command is `controller`,
with the values `operator` and `uiautomator`, because "session" already means
recording, media, Android Auto and MCP sessions, and did not say what was being
chosen. Internally, "session" still names the connection to one running runner.

Design:

- **Runner.** The host builds a small APK whose manifest targets the app, and signs
  it with the app's key. It holds a dependency-free Java bootstrap
  (`apps/session-bootstrap/`) and the Operator APK as an asset.
- **Class isolation.** Android puts a runner's classes ahead of the target app's on
  one class path, so bundling Kotlin or Koin directly could replace the app's own
  versions. The bootstrap loads the Operator through a `DexClassLoader` whose
  parent is the boot loader. On DroidSim, app and runner were observed with
  different `kotlin.Unit`, coroutines and `ViewCompat` classes.
- **Transport.** The runner emits logcat-shaped lines over a token-authenticated
  socket, so the host's existing envelope parser is unchanged. DroidSim uses
  loopback TCP; `adb logcat` returned nothing there. Full devices use an abstract
  unix socket through `adb forward`.
- **Input.** Gestures are replayed as injected motion events. The accessibility
  cache is cleared before each tree read, which DroidSim needs.

Checked with `validation/uiautomator-controller/run.mjs` on DroidSim and an API 35
emulator, using debug and release Operator APKs: click, coordinate tap, long press,
text into Compose, swipe, scroll, drag, back, screenshot, unsupported actions,
cleanup and a second start. A killed app was reported as `CONTROLLER_NOT_RUNNING`
on both. A wrong signing key was rejected on the emulator but accepted by DroidSim.

A full launcher app was also driven through this controller on DroidSim and on a physical
API 37 device: home, settings, scrolling and typing into a Compose text field. On
DroidSim it first needed a fallback for `UserManager.getUserProfiles()`, which throws
there and stopped its home screen from loading.

Observed differences on DroidSim:

- `am force-stop` of the target blocks while instrumentation runs.
- Home and recents have no destination, so they are rejected up front.

A debug build of a large launcher app was also driven on an API 37 physical phone:
snapshot, click, long press, page swipes, feed scroll, back, home, `open` and
screenshot. It exposed that `open` could not find any app, because the
first implementation replaced the app list with an empty one. The runner now queries
launchable apps through the target app, and the device check covers `open`.

If the app crashes while starting, `controller use uiautomator` can succeed before the crash. The
next command then reports `CONTROLLER_NOT_RUNNING`.

`am instrument` says only "Process crashed" on both targets, and DroidSim has no
logcat. The bootstrap therefore installs an uncaught exception handler that sends the
stack trace as an instrumentation status, then passes the crash to Android's own
handler. The host already keeps that output, so the reason survives the app process.

### Frame timing while attached

Measured on a Pixel 10 Pro (API 37) with a fresh layout in a minified, profileable
release build of a Compose launcher. `adb shell input` drove every gesture. The attached
controller took one snapshot first, then stayed idle while frames were timed with
`gfxinfo framestats`. Each state had four rounds, interleaved with the others.

| Gesture | Controller | Gestures | Frame p50 | Frame p90 | Missed deadlines |
| --- | --- | --- | --- | --- | --- |
| Open drawer | none | 20 | 12.1 ms | 26.0 ms | 9.0% |
| Open drawer | `operator` | 20 | 12.1 ms | 25.9 ms | 9.1% |
| Open drawer | `uiautomator` | 20 | 12.0 ms | 25.8 ms | 8.9% |
| Close drawer | none | 20 | 11.4 ms | 18.7 ms | 3.1% |
| Close drawer | `operator` | 20 | 11.5 ms | 19.3 ms | 3.7% |
| Close drawer | `uiautomator` | 20 | 11.1 ms | 18.9 ms | 3.3% |
| Drag an icon | none | 24 | 11.6 ms | 24.7 ms | 10.5% |
| Drag an icon | `operator` | 24 | 12.9 ms | 27.4 ms | 15.1% |
| Drag an icon | `uiautomator` | 24 | 11.8 ms | 24.6 ms | 10.7% |

- `operator` made the drag slightly slower. All four of its rounds missed more deadlines
  (14.4-15.5%) than any round in the other states (10.0-11.4%).
- `uiautomator` showed no difference from no controller beyond the variation between
  rounds.
- An earlier report of a 76-80 ms drag p90 with services on, against 9 ms with them off,
  was not reproduced. It used Operator 1.3.1 with three Operator-family services enabled,
  and its two states were not measured side by side. Which difference explains the gap is
  unknown.

This does not cover commands that read the screen during an animation, several services
at once, other apps or other devices. There was no frame-timeline trace to cross-check
`gfxinfo`. Take final performance numbers with no controller attached.

On API 37 `dumpsys accessibility` reports the connection as `Ui Automation[...]`, with a
space. A check for `UiAutomation` misses it.

Not established: other API levels, class isolation on a full device by direct
comparison, and large apps on DroidSim.
