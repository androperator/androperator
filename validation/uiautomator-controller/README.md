# uiautomator controller check

Drives the conformance app through the ordinary CLI with the `uiautomator`
controller. It covers clicks, long press, text, swipe, scroll, drag, back,
screenshots, unsupported actions, cleanup, replacing a controller, app crashes and,
on full devices, a killed app.

```bash
./gradlew :app:assembleDebug :apps:android:app-conformance:assembleDebug
npm --prefix apps/node run build
node validation/uiautomator-controller/run.mjs <device_serial> [operator_apk]
```

The serial can be a DroidSim instance, an emulator or a physical device. The check
installs the conformance app, so use a device you may change. Set
`KEEP_SCREENSHOT=<path>` to keep the captured image. It needs a device, so CI does
not run it; `apps/node/src/test/unit/controller.test.ts` covers the host side.
