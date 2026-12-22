import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emulatorBackend } from "../../adapters/android-emulator/index.js";
import { getDefaultRuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { ERROR_CODES } from "../../contracts/errors.js";
import {
  ensureSystemImageInstalled,
  normalizeEmulatorDataPartitionSize,
  startEmulatorByName,
  stopEmulatorByName,
  withEmulatorHint,
} from "../../domain/android-emulators/lifecycle.js";
import { fakeEmulators, SETTINGS } from "./fakes/fakeEmulators.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";

// How AVDs are created, launched, stopped and deleted is tested in @androperator/emulator.
const config = getDefaultRuntimeConfig({ runner: new FakeProcessRunner() });
const code = (expected: string) => (error: { code: string }) => error.code === expected;

describe("emulator lifecycle", () => {
  it("installs a missing system image after accepting licenses", async () => {
    const runner = new FakeProcessRunner();
    runner.queueResult({ code: 0, stdout: "Installed packages:\n", stderr: "" });
    runner.queueResult({ code: 0, stdout: "licenses accepted", stderr: "" });
    runner.queueResult({ code: 0, stdout: "installed", stderr: "" });
    runner.queueResult({ code: 0, stdout: "system-images;android-35;google_apis_playstore;arm64-v8a\n", stderr: "" });

    const config = getDefaultRuntimeConfig({ runner });
    await ensureSystemImageInstalled(config, "system-images;android-35;google_apis_playstore;arm64-v8a");

    assert.deepEqual(runner.calls.map((call) => [call.command, call.args]), [
      [config.sdkmanagerPath, ["--list_installed"]],
      [config.sdkmanagerPath, ["--licenses"]],
      [config.sdkmanagerPath, ["system-images;android-35;google_apis_playstore;arm64-v8a"]],
      [config.sdkmanagerPath, ["--list_installed"]],
    ]);
  });

  it("normalizes gigabyte data partition size values and rejects other units", () => {
    for (const size of ["16GB", "16g", "16gb"]) assert.equal(normalizeEmulatorDataPartitionSize(size), "16G");
    assert.throws(() => normalizeEmulatorDataPartitionSize("16384M"), (error: { code: string; details: { expectedFormat: string } }) =>
      error.code === ERROR_CODES.ANDROID_AVD_CREATE_FAILED && error.details.expectedFormat === "<positive_integer>G|GB");
    assert.throws(() => normalizeEmulatorDataPartitionSize("0G"), code(ERROR_CODES.ANDROID_AVD_CREATE_FAILED));
  });

  it("starts an AVD and enables developer settings on exactly the emulator it launched", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: {} });
    assert.equal((await startEmulatorByName(config, "Pixel")).serial, "emulator-5560");
    assert.deepEqual(calls, ["start Pixel", 'pin {"handle":{"launched":"Pixel"}}', ...SETTINGS]);
  });

  it("refuses a running AVD without asking the package to start it", async (t) => {
    // The package would wait for its boot, and would take it from the pool if it is free.
    for (const emulator of [{ serial: "emulator-5554" }, { serial: "emulator-5554", lease: "0123abcd" }]) {
      const { calls } = fakeEmulators(t, { Pixel: emulator });
      await assert.rejects(startEmulatorByName(config, "Pixel"), code(ERROR_CODES.EMULATOR_ALREADY_RUNNING));
      assert.deepEqual(calls, []);
      t.mock.restoreAll();
    }
  });

  it("refuses an AVD that runs but is offline, instead of waiting for its boot", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: { serial: "emulator-5554", offline: true } });
    await assert.rejects(startEmulatorByName(config, "Pixel"), code(ERROR_CODES.EMULATOR_ALREADY_RUNNING));
    assert.deepEqual(calls, []);
  });

  it("starts and stops as before where leases do not exist", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: {} });
    t.mock.method(emulatorBackend, "leaseStates", async () => undefined);
    assert.equal((await startEmulatorByName(config, "Pixel")).started, true);
    assert.deepEqual(await stopEmulatorByName(config, "Pixel"), { avdName: "Pixel", stopped: true });
    assert.deepEqual([calls[0], calls.at(-1)], ["start Pixel", "stop emulator-5560"]);
  });

  it("ends a lease whose emulator crashed or hangs, by its AVD's name or alias only", async (t) => {
    for (const [emulator, name, stopped] of [[{}, "Pixel-alias", false], [{ serial: "emulator-5554", offline: true }, "Pixel", true]] as const) {
      const { calls, emulators } = fakeEmulators(t, { Pixel: { ...emulator, lease: "0123abcd" }, Other: { serial: "emulator-5556" } });
      await assert.rejects(stopEmulatorByName(config, "Other", "0123abcd"),
        { code: "LEASE_WRONG_DEVICE", message: "Lease 0123abcd holds Pixel, not Other", details: { lease: "0123abcd", avd: "Pixel" } });
      assert.deepEqual(calls, []);
      assert.deepEqual(await stopEmulatorByName(config, name, "0123abcd"), { avdName: "Pixel", stopped });
      assert.equal(emulators.Pixel.lease, undefined);
      t.mock.restoreAll();
    }
  });

  it("stops an offline emulator, and says who holds it when it is leased", async (t) => {
    const { calls, emulators } = fakeEmulators(t, { Pixel: { serial: "emulator-5554", offline: true }, Held: { serial: "emulator-5556", offline: true, lease: "0123abcd" } });
    await assert.rejects(stopEmulatorByName(config, "Held"), code("LEASE_HELD"));
    assert.deepEqual(await stopEmulatorByName(config, "Pixel"), { avdName: "Pixel", stopped: true });
    assert.equal(emulators.Pixel.serial, undefined);
    assert.deepEqual(calls, ["stop emulator-5556", "stop emulator-5554"]);
  });

  it("does not call an emulator stopped that runs before adb lists it", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: {} });
    t.mock.method(emulatorBackend, "leaseStates", async () => [{ names: ["Pixel"], serial: null, runsUnleased: true }]);
    await assert.rejects(stopEmulatorByName(config, "Pixel"),
      { code: ERROR_CODES.EMULATOR_NOT_RUNNING, message: "Emulator Pixel is starting or stopping, and adb does not list it; try again in a minute", details: { name: "Pixel" } });
    assert.deepEqual(calls, []);
  });

  it("refuses a lease ID that no emulator has", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: { serial: "emulator-5554" } });
    await assert.rejects(stopEmulatorByName(config, "Pixel", "ffffffff"),
      { code: "LEASE_NOT_FOUND", message: "No emulator has lease ffffffff", details: { lease: "ffffffff" } });
    assert.deepEqual(calls, []);
  });

  it("matches a running AVD's name the way the host does", async (t) => {
    // A Mac finds `Pixel.ini` for `pixel`; Linux has two AVDs.
    const { calls, emulators } = fakeEmulators(t, { Pixel: { serial: "emulator-5554" } });
    if (process.platform !== "darwin") {
      await assert.rejects(stopEmulatorByName(config, "pixel"), code(ERROR_CODES.EMULATOR_NOT_RUNNING));
      return assert.deepEqual(calls, []);
    }
    await assert.rejects(startEmulatorByName(config, "pixel"), code(ERROR_CODES.EMULATOR_ALREADY_RUNNING));
    assert.deepEqual(calls, []);
    assert.deepEqual(await stopEmulatorByName(config, "pixel"), { avdName: "Pixel", stopped: true });
    assert.equal(emulators.Pixel.serial, undefined);
  });

  it("does not advise repeating a start that left the emulator running", async (t) => {
    const settingError = { code: "ADB_QUERY_FAILED", message: "adb timed out" };
    const failure = async (lease?: string, error: object = settingError) => {
      fakeEmulators(t, { Pixel: { lease, settingError: error } });
      try { await startEmulatorByName(config, "Pixel", lease); } catch (thrown) { return thrown as { code: string; hint: string }; } finally { t.mock.restoreAll(); }
      assert.fail("it started");
    };
    const unleased = await failure();
    assert.equal(unleased.code, ERROR_CODES.EMULATOR_START_FAILED);
    assert.match(unleased.hint, /This command started it.*`androperator emulator stop Pixel`.*start it again/);
    // A holder can repeat the start, and an emulator that is no longer this launch must not be stopped.
    assert.equal((await failure("0123abcd")).hint, emulatorBackend.errorHint(settingError));
    const changed = { code: "LEASE_TARGET_CHANGED", message: "superseded" };
    assert.equal((await failure(undefined, changed)).hint, emulatorBackend.errorHint(changed));
  });

  it("tells a lease's holder how to use the running AVD, and anyone else who has it", async (t) => {
    fakeEmulators(t, { Pixel: { serial: "emulator-5554" } });
    t.mock.method(emulatorBackend, "alreadyRunningHint", () => "the hint");
    await assert.rejects(startEmulatorByName(config, "Pixel"), { code: ERROR_CODES.EMULATOR_ALREADY_RUNNING,
      message: "Emulator Pixel is already running", details: { name: "Pixel" }, hint: "the hint" });
    t.mock.restoreAll();
    const hint = emulatorBackend.alreadyRunningHint("Pixel");
    if (process.platform !== "darwin" || process.arch !== "arm64") return assert.equal(hint, undefined);
    assert.match(hint!, /start Pixel --lease ID/);
    assert.match(hint!, /dist\/cli\.js"? lease status/);
  });

  it("changes no settings when another process starts the AVD first", async (t) => {
    const { calls, emulators } = fakeEmulators(t, { Pixel: {} });
    t.mock.method(emulatorBackend, "leaseStates", async () => { emulators.Pixel.serial = "emulator-5554"; return []; });
    await assert.rejects(startEmulatorByName(config, "Pixel"), code(ERROR_CODES.EMULATOR_ALREADY_RUNNING));
    assert.deepEqual(calls, ["start Pixel"]);
  });

  for (const serial of [undefined, "emulator-5554"]) {
    it(`lets a lease's holder start its emulator when it is ${serial ? "already running" : "stopped"}`, async (t) => {
      const { calls } = fakeEmulators(t, { Pixel: { serial, lease: "0123abcd" } });
      assert.equal((await startEmulatorByName(config, "Pixel", "0123abcd")).serial, serial ?? "emulator-5560");
      assert.deepEqual(calls, ["start Pixel as 0123abcd", 'pin {"lease":"0123abcd"}', ...SETTINGS]);
    });
  }

  it("reports a failed settings write as a failed start, with its cause and serial", async (t) => {
    const cause = { code: "LEASE_TARGET_CHANGED", message: "emulator-5560 no longer matches the pinned target" };
    fakeEmulators(t, { Pixel: { settingError: cause } });
    await assert.rejects(startEmulatorByName(config, "Pixel"), (error: { code: string; details: unknown }) => {
      assert.equal(error.code, ERROR_CODES.EMULATOR_START_FAILED);
      assert.deepEqual(error.details, { name: "Pixel", serial: "emulator-5560", cause });
      return true;
    });
  });

  it("stops by AVD name, with the lease when given, and only a running one", async (t) => {
    const { calls } = fakeEmulators(t, { Pixel: { serial: "emulator-5554" }, Held: { serial: "emulator-5556", lease: "0123abcd" }, Off: {} });
    assert.deepEqual(await stopEmulatorByName(config, "Pixel"), { avdName: "Pixel", stopped: true });
    await assert.rejects(stopEmulatorByName(config, "Held"), code("LEASE_HELD"));
    assert.deepEqual(await stopEmulatorByName(config, "Held", "0123abcd"), { avdName: "Held", stopped: true });
    await assert.rejects(stopEmulatorByName(config, "Off"), code(ERROR_CODES.EMULATOR_NOT_RUNNING));
    assert.deepEqual(calls, ["stop emulator-5554", "stop emulator-5556", "stop lease 0123abcd"]);
  });

  it("adds the package's advice to an error, naming a command that this install can run", () => {
    const held = { code: "LEASE_HELD", message: "Pixel is leased", details: { avd: "Pixel", holder: {} } };
    const { hint, ...rest } = withEmulatorHint(held) as typeof held & { hint: string };
    assert.deepEqual(rest, held);
    assert.ok(hint.includes(process.execPath) && /dist\/cli\.js"? lease status/.test(hint), hint);
    const plain = { code: "SOMETHING_ELSE", message: "no advice" };
    assert.equal(withEmulatorHint(plain), plain);
  });
});
