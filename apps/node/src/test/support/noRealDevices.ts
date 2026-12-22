// Loaded into every test file by scripts/test.mjs. Tests must behave the same whatever is
// plugged in, and must never act on a developer's phone or emulators: `adb` reports no
// devices, and the SDK tools refuse. A test that needs more supplies its own stand-in.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const tools = mkdtempSync(join(tmpdir(), "androperator-test-tools-"));
process.on("exit", () => rmSync(tools, { recursive: true, force: true }));

const refuse = 'echo "$(basename "$0") is disabled in tests" >&2\nexit 1\n';
writeFileSync(join(tools, "adb"), `#!/bin/sh
case "$1" in
  devices) echo "List of devices attached"; exit 0 ;;
  version|start-server) exit 0 ;;
esac
${refuse}`, { mode: 0o755 });
for (const tool of ["emulator", "sdkmanager", "avdmanager"]) {
  writeFileSync(join(tools, tool), `#!/bin/sh\n${refuse}`, { mode: 0o755 });
}

process.env.PATH = `${tools}${delimiter}${process.env.PATH ?? ""}`;
for (const name of ["ADB_PATH", "EMULATOR_PATH", "SDKMANAGER_PATH", "AVDMANAGER_PATH", "ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
  delete process.env[name];
}
// A daemon would outlive these stand-ins and then find the real tools, also for later runs.
process.env.ANDROPERATOR_NO_DAEMON = "1";
// Lease-guarded operations talk to the ADB server directly. They refuse one named like this.
process.env.ADB_SERVER_SOCKET = "localabstract:disabled-in-tests";
