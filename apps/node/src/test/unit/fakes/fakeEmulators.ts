import type { TestContext } from "node:test";
import { emulatorBackend } from "../../../adapters/android-emulator/index.js";
import type { ConfiguredAvdDetails, CreateAvdOptions } from "../../../adapters/android-emulator/contracts.js";

export const SUPPORTED_IMAGE = "system-images;android-35;google_apis_playstore;arm64-v8a";
export const SETTINGS = ["put global development_settings_enabled 1", "put global adb_enabled 1"];

export interface FakeEmulator {
  /** Defaults to supported. */
  apiLevel?: number;
  /** Its serial when it is running. */
  serial?: string;
  /** It runs, but adb does not list it as a usable device: early in its boot, or hung. */
  offline?: boolean;
  /** Using it without this lease is refused. */
  lease?: string;
  /** What starting it throws. */
  startError?: unknown;
  /** What pinning it for settings writes throws. */
  pinError?: unknown;
  /** What a settings write on it throws. */
  settingError?: unknown;
}

/**
 * Replaces the package backend with emulators in memory. `calls` lists every change that was
 * asked for, in order. Nothing here starts a process, so no real emulator can be affected.
 */
export function fakeEmulators(t: TestContext, emulators: Record<string, FakeEmulator>) {
  const calls: string[] = [];
  const details = (name: string): ConfiguredAvdDetails => {
    const avd: FakeEmulator | undefined = emulators[name];
    return {
      name, exists: avd !== undefined, running: avd?.serial !== undefined, apiLevel: avd ? avd.apiLevel ?? 35 : null, abi: "arm64-v8a",
      playStore: true, deviceProfile: "pixel_7", systemImage: SUPPORTED_IMAGE,
    };
  };
  const bySerial = (serial: string) => Object.entries(emulators).find(([, avd]) => avd.serial === serial)!;
  const refuseUnlessHeld = (name: string, lease: string | undefined) => {
    if (emulators[name].lease === lease) return;
    throw lease === undefined
      ? { code: "LEASE_HELD", message: `${name} is leased`, details: { avd: name, holder: { purpose: "tests" } } }
      : { code: "LEASE_WRONG_DEVICE", message: "not this lease" };
  };

  t.mock.method(emulatorBackend, "assertRequiredEmulatorTools", async () => {});
  t.mock.method(emulatorBackend, "inspectConfiguredAvd", async (name: string) => details(name));
  t.mock.method(emulatorBackend, "listConfiguredAvds", async () => Object.keys(emulators).map(details));
  t.mock.method(emulatorBackend, "listRunningEmulators", async () => Object.entries(emulators)
    .filter(([, avd]) => avd.serial !== undefined && !avd.offline)
    .map(([avdName, avd]) => ({ type: "emulator", avdName, serial: avd.serial!, booted: true })));
  t.mock.method(emulatorBackend, "createAvd", async (_config: unknown, options: CreateAvdOptions) => {
    calls.push(`create ${options.name} ${options.dataPartitionSize}`);
    emulators[options.name] = {};
  });
  t.mock.method(emulatorBackend, "startEmulator", async (_config: unknown, { name, lease }: { name: string; lease?: string }) => {
    calls.push(`start ${name}${lease ? ` as ${lease}` : ""}`);
    const avd: FakeEmulator | undefined = emulators[name];
    if (!avd) throw { code: "EMULATOR_NOT_FOUND", message: `No AVD named ${name}`, details: { name } };
    if (avd.startError) throw avd.startError;
    refuseUnlessHeld(name, lease);
    if (avd.offline) throw { code: "EMULATOR_BOOT_TIMEOUT", message: `Timed out waiting for ${avd.serial}`, details: { serial: avd.serial } };
    const started = avd.serial === undefined;
    avd.serial ??= "emulator-5560";
    return { avdName: name, serial: avd.serial, booted: true, started, handle: started && !lease ? { launched: name } : null };
  });
  t.mock.method(emulatorBackend, "stopEmulator", async (_config: unknown, { serial, lease }: { serial: string; lease?: string }) => {
    calls.push(`stop ${serial}${lease ? ` as ${lease}` : ""}`);
    const [avdName, avd] = bySerial(serial);
    refuseUnlessHeld(avdName, lease);
    avd.serial = undefined;
    return { avdName, serial, stopped: true };
  });
  t.mock.method(emulatorBackend, "leaseStates", async () => Object.entries(emulators)
    .map(([name, avd]) => ({ names: [name, `${name}-alias`], serial: avd.serial ?? null, runsUnleased: avd.serial !== undefined && !avd.lease, lease: avd.lease })));
  t.mock.method(emulatorBackend, "stopLease", async (_config: unknown, lease: string) => {
    calls.push(`stop lease ${lease}`);
    const [avdName, avd] = Object.entries(emulators).find(([, { lease: held }]) => held === lease)!;
    const stopped = avd.serial !== undefined;
    avd.serial = avd.lease = undefined;
    return { avdName, stopped };
  });
  t.mock.method(emulatorBackend, "pinTarget", async (_config: unknown, from: Record<string, unknown>) => {
    calls.push(`pin ${JSON.stringify(from)}`);
    if (typeof from.serial === "string") {
      const [name, { pinError }] = bySerial(from.serial);
      refuseUnlessHeld(name, undefined);
      if (pinError) throw pinError;
    }
    return from;
  });
  t.mock.method(emulatorBackend, "writeDeviceSetting", async (_config: unknown, _target: unknown, setting: { namespace: string; key: string; value: string }) => {
    const failure = Object.values(emulators).find((avd) => avd.settingError)?.settingError;
    if (failure) throw failure;
    calls.push(`put ${setting.namespace} ${setting.key} ${setting.value}`);
  });
  return { calls, emulators };
}
