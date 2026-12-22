import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { adbEndpoint, packageEmulatorBackend as backend } from "../../adapters/android-emulator/packageBackend.js";
import { getDefaultRuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { createAndroperatorLogger } from "../../adapters/logger.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";

const success = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const image = "system-images;android-35;google_apis_playstore;arm64-v8a";

test("package ADB bridge clears ambient serial for discovery and logs each selected emulator", async () => {
  const runner = new FakeProcessRunner();
  runner.queueResult(success("List of devices attached\nemulator-5554\tdevice\n"));
  runner.queueResult(success("test-avd\nOK\n"));
  runner.queueResult(success("1\n"));
  runner.queueResult(success("1\n"));
  const events: string[] = [];
  const logger = createAndroperatorLogger({ logLevel: "debug", fileLogging: false });
  logger.emit = (event) => { events.push(`${event.event}:${event.deviceId ?? ""}`); };
  const config = getDefaultRuntimeConfig({ runner, deviceId: "unrelated-device", logger, adbPath: "custom-adb" });
  assert.deepEqual(await backend.listRunningEmulators(config), [{ type: "emulator", avdName: "test-avd", serial: "emulator-5554", booted: true }]);
  assert.deepEqual(runner.calls.map((call) => call.args), [
    ["devices"], ["-s", "emulator-5554", "emu", "avd", "name"],
    ["-s", "emulator-5554", "shell", "getprop", "sys.boot_completed"],
    ["-s", "emulator-5554", "shell", "getprop", "dev.bootcomplete"],
  ]);
  assert.ok(runner.calls.every((call) => call.command === "custom-adb"));
  assert.equal(events.filter((event) => event === "adb.command:").length, 1);
  assert.equal(events.filter((event) => event === "adb.command:emulator-5554").length, 3);
});

const leasesSupported = process.platform === "darwin" && process.arch === "arm64";

test("adapter names the ADB server that adb itself would use", () => {
  assert.equal(adbEndpoint({}), "tcp:localhost:5037");
  assert.equal(adbEndpoint({ ANDROID_ADB_SERVER_PORT: "5038" }), "tcp:localhost:5038");
  assert.equal(adbEndpoint({ ANDROID_ADB_SERVER_ADDRESS: "::1", ANDROID_ADB_SERVER_PORT: "5038" }), "tcp:[::1]:5038");
  assert.equal(adbEndpoint({ ADB_SERVER_SOCKET: "tcp:5039", ANDROID_ADB_SERVER_PORT: "5038" }), "tcp:5039");
});

test("guarded operations refuse an ADB server that leases cannot cover, before any command", { skip: !leasesSupported && "no leases here" }, async () => {
  const runner = new FakeProcessRunner();
  const config = getDefaultRuntimeConfig({ runner });
  for (const run of [
    () => backend.startEmulator(config, { name: "test-avd" }),
    () => backend.stopEmulator(config, { serial: "emulator-5554" }),
    () => backend.pinTarget(config, { serial: "emulator-5554" }),
    () => backend.deleteAvd(config, "test-avd"),
    () => backend.createAvd(config, { name: "test-avd", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G", replace: true, acceptLicenses: true }),
  ]) await assert.rejects(run, (error: { code: string }) => error.code === "LEASE_REMOTE_ENDPOINT");
  assert.equal(runner.calls.length, 0);
});

test("an ADB server that leases cannot cover is blamed on the variable that named it", { skip: !leasesSupported && "no leases here" }, async (t) => {
  const names = ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"];
  const before = names.map((name) => process.env[name]);
  const set = (values: Array<string | undefined>) => names.forEach((name, i) => {
    if (values[i] === undefined) delete process.env[name]; else process.env[name] = values[i];
  });
  t.after(() => set(before));
  for (const [values, source] of [
    [["tcp:10.0.0.5:5037", undefined, undefined], "ADB_SERVER_SOCKET"],
    [[undefined, "10.0.0.5", undefined], "ANDROID_ADB_SERVER_ADDRESS"],
    [[undefined, undefined, "abc"], "ANDROID_ADB_SERVER_PORT"],
  ] as const) {
    set([...values]);
    const runner = new FakeProcessRunner();
    await assert.rejects(backend.startEmulator(getDefaultRuntimeConfig({ runner }), { name: "test-avd" }),
      (error: { message: string; details: { source: string } }) => {
        assert.equal(error.details.source, source);
        assert.ok(error.message.includes(source) && (source === names[0] || !error.message.includes(names[0])), error.message);
        return true;
      });
    assert.equal(runner.calls.length, 0);
  }
});

// Where leases work, the package's lease engine does this discovery and its own tests cover it.
test("package refuses inconclusive discovery and preserves error codes", { skip: leasesSupported && "covered by leases here" }, async () => {
  const runner = new FakeProcessRunner();
  runner.queueResult({ code: 1, stdout: "", stderr: "adb unavailable" });
  const config = getDefaultRuntimeConfig({ runner });
  await assert.rejects(backend.deleteAvd(config, "test-avd"), { code: "ADB_QUERY_FAILED" });
  assert.equal(runner.calls.length, 1);
  runner.queueResult(success("List of devices attached\nemulator-5554\toffline\n"));
  await assert.rejects(backend.deleteAvd(config, "test-avd"), { code: "EMULATOR_ALREADY_RUNNING" });
  assert.equal(runner.calls.length, 2);
});

test("package verifies installed images and understands Android CLI shim output", async () => {
  const runner = new FakeProcessRunner();
  const config = getDefaultRuntimeConfig({ runner });
  runner.queueResult(success(`Installed packages:\n ${image.replaceAll(";", "/")} 9.0.0 Installed image`));
  await backend.ensureSystemImageInstalled(config, image, { acceptLicenses: true });
  assert.equal(runner.calls.length, 1);
  runner.queueResult(success());
  runner.queueResult(success("Skipping install"));
  runner.queueResult(success());
  await assert.rejects(backend.ensureSystemImageInstalled(config, image, { acceptLicenses: false }), { code: "ANDROID_SYSTEM_IMAGE_INSTALL_FAILED" });
});

test("package inspection follows locator paths while leaving compatibility to the consumer", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "emulator-package-locator-"));
  const previous = process.env.ANDROID_AVD_HOME;
  process.env.ANDROID_AVD_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const data = join(root, "redirected");
  await mkdir(data);
  await writeFile(join(root, "test-avd.ini"), `path=${data}\ntarget=android-35\n`);
  await writeFile(join(data, "config.ini"), "hw.device.name=pixel_7\n");
  const avd = await backend.inspectConfiguredAvd("test-avd");
  assert.equal(avd.deviceProfile, "pixel_7");
  assert.equal("supported" in avd, false);
});
