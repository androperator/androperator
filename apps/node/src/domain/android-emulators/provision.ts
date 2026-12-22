import { emulatorBackend } from "../../adapters/android-emulator/index.js";
import type { RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { assertRequiredEmulatorTools } from "./hostRequirements.js";
import { type AndroperatorError, ERROR_CODES } from "../../contracts/errors.js";
import {
  DEFAULT_EMULATOR_DEVICE_PROFILE,
  DEFAULT_EMULATOR_SYSTEM_IMAGE,
} from "./constants.js";
import { inspectConfiguredAvd, listConfiguredAvds } from "./configuredAvds.js";
import { alreadyRunning, buildDefaultEmulatorAvdName, createAvd, startAndPrepareEmulator } from "./lifecycle.js";
import { isSameAvdName, listRunningEmulators } from "./runningEmulators.js";
import type { ProvisionedEmulator } from "./types.js";

function buildError(
  code: AndroperatorError["code"],
  message: string,
  details?: Record<string, unknown>
): AndroperatorError {
  return { code, message, details };
}

/** Another task has this AVD, or its lease record is unusable. Another AVD may still be free. */
const BLOCKED_CODES = new Set<string | undefined>([
  "LEASE_HELD", "LEASE_RESERVED", "LEASE_CORRUPT_RECORD", "LEASE_CONFLICTING_RECORDS", "LEASE_NOT_GONE", "LEASE_ENDPOINT_MISMATCH",
  "LEASE_BOOT_UNCONFIRMED", // it does not respond
  ERROR_CODES.EMULATOR_ALREADY_RUNNING, // it is starting or stopping
]);

function isBlocked(error: unknown, wasRunning: boolean): boolean {
  const { code, details } = error as { code?: string; details?: { cause?: { code?: string } } };
  if (BLOCKED_CODES.has(code)) return true;
  // Someone else's emulator may hang. One that this command launched must not be left for another.
  if (wasRunning && code === ERROR_CODES.EMULATOR_BOOT_TIMEOUT) return true;
  // A record can claim either kind after it was found or started.
  return code === ERROR_CODES.EMULATOR_START_FAILED && (wasRunning || details?.cause?.code === "LEASE_TARGET_CHANGED");
}

export async function provisionEmulator(
  config: RuntimeConfig,
  options?: {
    name?: string;
    systemImage?: string;
    deviceProfile?: string;
    dataPartitionSize?: string;
  }
): Promise<ProvisionedEmulator> {
  await assertRequiredEmulatorTools(config);

  const desiredName = options?.name ?? buildDefaultEmulatorAvdName(options?.dataPartitionSize);
  const systemImage = options?.systemImage ?? DEFAULT_EMULATOR_SYSTEM_IMAGE;
  const deviceProfile = options?.deviceProfile ?? DEFAULT_EMULATOR_DEVICE_PROFILE;

  const prepared = async (avdName: string, reused: boolean, created: boolean): Promise<ProvisionedEmulator> => {
    const { serial, started } = await startAndPrepareEmulator(config, avdName, { reuseRunning: reused });
    return { type: "emulator", avdName, serial, booted: true, created, started, reused };
  };

  // Running emulators first, then the requested name, then the rest by name.
  const running = (await listRunningEmulators(config)).filter((emulator) => emulator.supported).map((emulator) => emulator.avdName);
  const configured = (await listConfiguredAvds(config)).filter((avd) => avd.supported).map((avd) => avd.name)
    .sort((a, b) => Number(b === desiredName) - Number(a === desiredName) || a.localeCompare(b));
  const states = await emulatorBackend.leaseStates(config) ?? [];
  let blocked: unknown;
  for (const name of new Set([...running, ...configured])) {
    const wasRunning = running.some((other) => isSameAvdName(other, name));
    try {
      // adb lists it as offline, so a start would only wait for it.
      if (!wasRunning && states.some((state) => state.runsUnleased && state.names.some((other) => isSameAvdName(other, name)))) throw alreadyRunning(name);
      return await prepared(name, true, false);
    } catch (error) {
      if (!isBlocked(error, wasRunning)) throw error;
      blocked ??= error;
    }
  }
  // Waiting or asking for one of these is better than adding another emulator to the host.
  if (blocked !== undefined) throw blocked;

  const desired = await inspectConfiguredAvd(desiredName);
  if (desired.exists && !desired.supported) {
    throw buildError(
      ERROR_CODES.EMULATOR_UNSUPPORTED,
      `Existing AVD ${desiredName} is unsupported and cannot be auto-provisioned`,
      { name: desiredName, unsupportedReasons: desired.unsupportedReasons }
    );
  }

  if (!desired.exists) {
    await createAvd(config, {
      name: desiredName,
      systemImage,
      deviceProfile,
      dataPartitionSize: options?.dataPartitionSize,
    });
  }

  return prepared(desiredName, false, !desired.exists);
}
