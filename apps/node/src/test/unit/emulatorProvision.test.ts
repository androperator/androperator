import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emulatorBackend } from "../../adapters/android-emulator/index.js";
import { getDefaultRuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { ERROR_CODES } from "../../contracts/errors.js";
import { provisionEmulator } from "../../domain/android-emulators/provision.js";
import { fakeEmulators, SETTINGS } from "./fakes/fakeEmulators.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";

const config = getDefaultRuntimeConfig({ runner: new FakeProcessRunner() });
const code = (expected: string) => (error: { code: string }) => error.code === expected;
const result = (avdName: string, serial: string, flags: { created: boolean; started: boolean; reused: boolean }) =>
  ({ type: "emulator", avdName, serial, booted: true, ...flags });

describe("emulator provisioning", () => {
  it("reuses a running supported emulator before starting another", async (t) => {
    const { calls } = fakeEmulators(t, { "androperator-pixel-12gb": {}, Running: { serial: "emulator-5554" } });
    assert.deepEqual(await provisionEmulator(config), result("Running", "emulator-5554", { created: false, started: false, reused: true }));
    assert.deepEqual(calls, ["start Running", 'pin {"serial":"emulator-5554"}', ...SETTINGS]);
  });

  it("starts the default AVD when none are running", async (t) => {
    fakeEmulators(t, { A: {}, "androperator-pixel-12gb": {} });
    assert.deepEqual(await provisionEmulator(config), result("androperator-pixel-12gb", "emulator-5560", { created: false, started: true, reused: true }));
  });

  it("starts the first supported AVD by name when the default does not exist", async (t) => {
    fakeEmulators(t, { C: {}, B: {}, A: { apiLevel: 36 } });
    assert.deepEqual(await provisionEmulator(config), result("B", "emulator-5560", { created: false, started: true, reused: true }));
  });

  it("creates a supported AVD when none exist", async (t) => {
    const { calls } = fakeEmulators(t, { Other: { apiLevel: 36, serial: "emulator-5554" } });
    assert.deepEqual(await provisionEmulator(config, { dataPartitionSize: "20GB" }),
      result("androperator-pixel-20gb", "emulator-5560", { created: true, started: true, reused: false }));
    assert.deepEqual(calls, ["create androperator-pixel-20gb 20GB", "start androperator-pixel-20gb",
      'pin {"handle":{"launched":"androperator-pixel-20gb"}}', ...SETTINGS]);
  });

  it("skips emulators that others hold and leaves them unchanged", async (t) => {
    const { calls } = fakeEmulators(t, {
      Leased: { serial: "emulator-5554", lease: "0123abcd" },
      Reserved: { startError: { code: "LEASE_RESERVED", message: "reserved" } },
      Corrupt: { startError: { code: "LEASE_CORRUPT_RECORD", message: "corrupt" } },
      Conflicting: { startError: { code: "LEASE_CONFLICTING_RECORDS", message: "conflicting" } },
      Booting: { startError: { code: "EMULATOR_ALREADY_RUNNING", message: "starting or stopping" } },
      Closing: { startError: { code: "LEASE_NOT_GONE", message: "not confirmed gone" } },
      Elsewhere: { startError: { code: "LEASE_ENDPOINT_MISMATCH", message: "another ADB server" } },
      Free: {},
    });
    assert.equal((await provisionEmulator(config)).avdName, "Free");
    assert.deepEqual(calls, ["start Leased", "start Booting", "start Closing", "start Conflicting", "start Corrupt", "start Elsewhere", "start Free",
      'pin {"handle":{"launched":"Free"}}', ...SETTINGS]);
  });

  it("skips a running emulator that a lease record claims, and says how to free it", async (t) => {
    const cause = { code: "LEASE_TARGET_CHANGED", message: "Running or emulator-5554 has a record" };
    const { calls, emulators } = fakeEmulators(t, { Running: { serial: "emulator-5554", pinError: cause }, Free: {} });
    assert.equal((await provisionEmulator(config)).avdName, "Free");
    assert.deepEqual(calls, ["start Running", 'pin {"serial":"emulator-5554"}', "start Free", 'pin {"handle":{"launched":"Free"}}', ...SETTINGS]);
    delete emulators.Free;
    await assert.rejects(provisionEmulator(config), (error: { code: string; hint: string; details: object }) => {
      assert.equal(error.code, ERROR_CODES.EMULATOR_START_FAILED);
      assert.deepEqual(error.details, { name: "Running", serial: "emulator-5554", cause });
      assert.match(error.hint, /emulator-5554.*lease status.*lease recover --avd/);
      return true;
    });
  });

  it("skips a running emulator that is offline or does not respond", async (t) => {
    const timeout = { code: "EMULATOR_BOOT_TIMEOUT", message: "timed out", details: { serial: "emulator-5554" } };
    const settings = { code: "ADB_QUERY_FAILED", message: "settings put timed out" };
    for (const [stuck, tried] of [
      [{ serial: "emulator-5554", offline: true }, []], // the package would wait four minutes for it
      [{ serial: "emulator-5554", startError: { code: "LEASE_BOOT_UNCONFIRMED", message: "no boot ID" } }, ["start A"]],
      [{ serial: "emulator-5554", startError: timeout }, ["start A"]],
      [{ serial: "emulator-5554", pinError: settings }, ["start A", 'pin {"serial":"emulator-5554"}']],
    ] as const) {
      const { calls, emulators } = fakeEmulators(t, { A: { ...stuck }, B: {} });
      assert.equal((await provisionEmulator(config)).avdName, "B");
      assert.deepEqual(calls, [...tried, "start B", 'pin {"handle":{"launched":"B"}}', ...SETTINGS]);
      calls.length = 0;
      delete emulators.B;
      await assert.rejects(provisionEmulator(config), (error: { code: string }) =>
        error.code === ("offline" in stuck ? "EMULATOR_ALREADY_RUNNING" : "pinError" in stuck ? "EMULATOR_START_FAILED" : stuck.startError.code));
      assert.deepEqual(calls, tried);
      t.mock.restoreAll();
    }
  });

  it("does not leave an emulator that it launched itself for another", async (t) => {
    const timeout = { code: "EMULATOR_BOOT_TIMEOUT", message: "timed out", details: { serial: "emulator-5560" } };
    const settings = { code: "ADB_QUERY_FAILED", message: "settings put timed out" };
    for (const [avd, expected] of [[{ startError: timeout }, "EMULATOR_BOOT_TIMEOUT"], [{ settingError: settings }, "EMULATOR_START_FAILED"]] as const) {
      const { calls } = fakeEmulators(t, { A: avd, B: {} });
      await assert.rejects(provisionEmulator(config), code(expected));
      assert.ok(!calls.includes("start B"));
      t.mock.restoreAll();
    }
  });

  it("reports the first refusal and creates nothing when every supported emulator is taken", async (t) => {
    const { calls } = fakeEmulators(t, {
      Leased: { serial: "emulator-5554", lease: "0123abcd" },
      Reserved: { startError: { code: "LEASE_RESERVED", message: "reserved" } },
    });
    await assert.rejects(provisionEmulator(config),
      { code: "LEASE_HELD", message: "Leased is leased", details: { avd: "Leased", holder: { purpose: "tests" } } });
    assert.deepEqual(calls, ["start Leased", "start Reserved"]);
  });

  it("stops at a failure that another AVD would not avoid", async (t) => {
    const { calls } = fakeEmulators(t, { A: { startError: { code: "LEASE_MAINTENANCE", message: "paused" } }, B: {} });
    await assert.rejects(provisionEmulator(config), { code: "LEASE_MAINTENANCE", message: "paused" });
    assert.deepEqual(calls, ["start A"]);
  });

  it("refuses to auto-provision an existing unsupported default AVD", async (t) => {
    const { calls } = fakeEmulators(t, { "androperator-pixel-12gb": { apiLevel: 34 } });
    await assert.rejects(provisionEmulator(config), (error: { code: string }) => error.code === ERROR_CODES.EMULATOR_UNSUPPORTED);
    assert.deepEqual(calls, []);
  });

  it("throws ANDROID_SDK_TOOL_MISSING before looking for emulators when an SDK tool is unavailable", async (t) => {
    const runner = new FakeProcessRunner();
    runner.queueResult({ code: 0, stdout: "usage", stderr: "" }); // adb ok
    runner.queueResult({ code: 127, stdout: "", stderr: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }); // emulator missing
    runner.queueResult({ code: 0, stdout: "usage", stderr: "" }); // sdkmanager ok
    runner.queueResult({ code: 0, stdout: "usage", stderr: "" }); // avdmanager ok
    const list = t.mock.method(emulatorBackend, "listRunningEmulators", async () => []);
    await assert.rejects(provisionEmulator(getDefaultRuntimeConfig({ runner })),
      (error: { code: string }) => error.code === ERROR_CODES.ANDROID_SDK_TOOL_MISSING);
    assert.equal(list.mock.callCount(), 0);
  });
});
