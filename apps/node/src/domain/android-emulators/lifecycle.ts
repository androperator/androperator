import { emulatorBackend } from "../../adapters/android-emulator/index.js";
import type { RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import type { EmulatorLeaseState, StartedEmulator } from "../../adapters/android-emulator/contracts.js";
import { ERROR_CODES } from "../../contracts/errors.js";
import { DEFAULT_EMULATOR_AVD_NAME, DEFAULT_EMULATOR_DATA_PARTITION_SIZE,
  DEFAULT_EMULATOR_DEVICE_PROFILE, DEFAULT_EMULATOR_SYSTEM_IMAGE } from "./constants.js";
import { isSameAvdName, resolveRunningEmulatorByName } from "./runningEmulators.js";

export function normalizeEmulatorDataPartitionSize(size: string): string {
  return emulatorBackend.normalizeEmulatorDataPartitionSize(size);
}
export function validateAvdName(name: string): void {
  emulatorBackend.validateAvdName(name);
}
export function buildDefaultEmulatorAvdName(size: string = DEFAULT_EMULATOR_DATA_PARTITION_SIZE): string {
  const normalizedSize = normalizeEmulatorDataPartitionSize(size).toLowerCase().replace(/g$/, "gb");
  return `${DEFAULT_EMULATOR_AVD_NAME}-${normalizedSize}`;
}
export function isSystemImageInstalled(config: RuntimeConfig, systemImage: string): Promise<boolean> {
  return emulatorBackend.isSystemImageInstalled(config, systemImage);
}
export function acceptAndroidSdkLicenses(config: RuntimeConfig): Promise<void> {
  return emulatorBackend.acceptAndroidSdkLicenses(config);
}
export function ensureSystemImageInstalled(config: RuntimeConfig, systemImage: string = DEFAULT_EMULATOR_SYSTEM_IMAGE): Promise<void> {
  return emulatorBackend.ensureSystemImageInstalled(config, systemImage, { acceptLicenses: true });
}
export function createAvd(config: RuntimeConfig, options: {
  name: string; systemImage?: string; deviceProfile?: string; dataPartitionSize?: string;
}): Promise<void> {
  return emulatorBackend.createAvd(config, {
    name: options.name,
    systemImage: options.systemImage ?? DEFAULT_EMULATOR_SYSTEM_IMAGE,
    deviceProfile: options.deviceProfile ?? DEFAULT_EMULATOR_DEVICE_PROFILE,
    dataPartitionSize: options.dataPartitionSize ?? DEFAULT_EMULATOR_DATA_PARTITION_SIZE,
    replace: true,
    acceptLicenses: true,
  });
}
export function deleteAvd(config: RuntimeConfig, name: string): Promise<void> {
  return emulatorBackend.deleteAvd(config, name);
}

/** Boot allowance for a cold start, including the first boot of a new AVD. */
const START_TIMEOUT_SECONDS = 240;

/**
 * Starts an AVD, or finds it running, and enables Developer Options and adb on it.
 * Without `lease` this refuses an emulator that is leased.
 */
export async function startAndPrepareEmulator(
  config: RuntimeConfig,
  name: string,
  options: { lease?: string; reuseRunning?: boolean } = {},
): Promise<StartedEmulator> {
  const { lease } = options;
  const started = await emulatorBackend.startEmulator(config, { name, lease, bootTimeoutSeconds: START_TIMEOUT_SECONDS });
  if (!started.started && lease === undefined && !options.reuseRunning) throw alreadyRunning(name);
  const { serial } = started;
  try {
    const target = await emulatorBackend.pinTarget(config,
      lease !== undefined ? { lease } : started.handle ? { handle: started.handle } : { serial });
    for (const key of ["development_settings_enabled", "adb_enabled"]) {
      await emulatorBackend.writeDeviceSetting(config, target, { namespace: "global", key, value: "1" });
    }
  } catch (cause) {
    const { code } = cause as { code?: string };
    // The package's advice is often to try again, which is refused here because the emulator now runs.
    const hint = !started.started && code === "LEASE_TARGET_CHANGED" ? emulatorBackend.claimedHint(serial)
      : lease === undefined && !options.reuseRunning && code !== "LEASE_TARGET_CHANGED" ? `This command started it, so you can stop it with \`androperator emulator stop ${name}\` and start it again.`
      : emulatorBackend.errorHint(cause as { code?: string; details?: unknown });
    throw {
      code: ERROR_CODES.EMULATOR_START_FAILED,
      message: `Emulator ${serial} is running, but Developer Options and adb could not be enabled on it: ${(cause as Error).message}`,
      details: { name, serial, cause },
      ...(hint === undefined ? {} : { hint }),
    };
  }
  return started;
}

/** `emulator start`: the AVD must not be running yet, unless the caller holds its lease. */
export async function startEmulatorByName(config: RuntimeConfig, name: string, lease?: string): Promise<StartedEmulator> {
  // Checked first: the package would wait for someone else's emulator to boot, and would take an
  // emulator that its last holder left running for the next task.
  if (lease === undefined && (await resolveRunningEmulatorByName(config, name) || (await leaseStateOf(config, name))?.runsUnleased)) throw alreadyRunning(name);
  return startAndPrepareEmulator(config, name, { lease });
}

/** Also knows an emulator that adb lists as offline, and that `listRunningEmulators` therefore leaves out. */
async function leaseStateOf(config: RuntimeConfig, name: string): Promise<EmulatorLeaseState | undefined> {
  return (await emulatorBackend.leaseStates(config))?.find((state) => state.names.some((other) => isSameAvdName(other, name)));
}

/** With `lease`, ends that lease too, also when its emulator has crashed or does not respond. */
export async function stopEmulatorByName(config: RuntimeConfig, name: string, lease?: string): Promise<{ avdName: string; stopped: boolean }> {
  validateAvdName(name);
  const states = lease === undefined ? undefined : await emulatorBackend.leaseStates(config);
  if (lease !== undefined && states) {
    const held = states.find((state) => state.lease === lease);
    if (!held) throw { code: "LEASE_NOT_FOUND", message: `No emulator has lease ${lease}`, details: { lease } };
    if (!held.names.some((other) => isSameAvdName(other, name))) {
      throw { code: "LEASE_WRONG_DEVICE", message: `Lease ${lease} holds ${held.names[0]}, not ${name}`, details: { lease, avd: held.names[0] } };
    }
    return emulatorBackend.stopLease(config, lease);
  }
  const running = await resolveRunningEmulatorByName(config, name);
  const state = running ? undefined : await leaseStateOf(config, name);
  const serial = running?.serial ?? state?.serial;
  if (!serial) {
    throw { code: ERROR_CODES.EMULATOR_NOT_RUNNING, details: { name }, message: state?.runsUnleased
      ? `Emulator ${name} is starting or stopping, and adb does not list it; try again in a minute` : `Emulator ${name} is not running` };
  }
  const { stopped } = await emulatorBackend.stopEmulator(config, { serial, lease });
  return { avdName: running?.avdName ?? state!.names[0], stopped };
}

export function alreadyRunning(name: string) {
  const hint = emulatorBackend.alreadyRunningHint(name);
  return { code: ERROR_CODES.EMULATOR_ALREADY_RUNNING, message: `Emulator ${name} is already running`, details: { name },
    ...(hint === undefined ? {} : { hint }) };
}

/** The error as callers see it: unchanged, plus the package's advice on what to do next. */
export function withEmulatorHint(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("code" in error) || "hint" in error) return error;
  const hint = emulatorBackend.errorHint(error as { code?: string; details?: unknown });
  return hint === undefined ? error : { ...error, hint };
}
