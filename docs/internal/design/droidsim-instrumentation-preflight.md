# DroidSim instrumentation backend: preflight

Status: preflight and first experiments only. No production code changed.
Evidence was gathered with DroidSim `0.1.0-bazel` (Android CLI `1.1.17205650`,
reached with `ANDROID_CLI_APKSIM=1 android apksim --`) and a full Android
emulator as the control. See [change evaluation lessons](change-evaluation.md).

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
| Long-lived session, eight commands, three pipelined, correlated ids | pass, 0.24 to 0.31 s total, ready signal about 1.1 to 1.9 s | channel pass; see limits |
| Clean quit, second session on the same instance | pass, exit code 0, no leftover process or listener | exit code 0 |
| Client disconnects without `quit` | runner ends, exit code 1, no leftovers | not run |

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
- The emulator control ran the UI commands in the earlier single-shot probe.
  In the session run on the emulator, another app held the foreground, so the
  UI commands there did not find their target. That run proves the channel
  only.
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
