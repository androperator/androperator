import type { RuntimeConfig } from "../android-bridge/runtimeConfig.js";
import type { AndroidSdkTool } from "../android-sdk/hostToolClient.js";
import type { EmulatorHandle, PinnedTarget } from "@androperator/emulator";

export type { EmulatorHandle, PinnedTarget };

/** SDK facts only. Compatibility and provisioning decisions belong to the consumer. */
export interface ConfiguredAvdDetails {
  name: string;
  exists: boolean;
  running: boolean;
  apiLevel: number | null;
  abi: string | null;
  playStore: boolean;
  deviceProfile: string | null;
  systemImage: string | null;
}

export interface RunningEmulatorDetails {
  type: "emulator";
  avdName: string;
  serial: string;
  booted: boolean;
}

export interface HostToolAvailability {
  tool: AndroidSdkTool;
  available: boolean;
}

/** Consumer policy must be explicit before invoking a backend. */
export interface CreateAvdOptions {
  name: string;
  systemImage: string;
  deviceProfile: string;
  dataPartitionSize: string;
  replace: boolean;
  acceptLicenses: boolean;
}

export interface StartEmulatorOptions {
  name: string;
  /** Start as the holder of this lease. */
  lease?: string;
  bootTimeoutSeconds?: number;
}

export interface StartedEmulator {
  avdName: string;
  serial: string;
  /** False when the AVD was already running. */
  started: boolean;
  handle: EmulatorHandle | null;
}

export interface EmulatorLeaseState {
  /** The AVD's name first, then its aliases. */
  names: string[];
  /** Where it runs, or where its record says it does. */
  serial: string | null;
  runsUnleased: boolean;
  lease?: string;
}

/**
 * Consumer-owned boundary, not a public CLI or package API.
 * Preserve structured errors and the supplied runner/ADB diagnostics.
 * Every change to an emulator goes through these calls: on Apple silicon Macs they
 * refuse a device that another task has leased. Do not start, stop or configure
 * emulators with raw SDK or ADB commands instead.
 */
export interface EmulatorBackend {
  getAvdRoot(): string;
  inspectConfiguredAvd(name: string, runningNames?: Set<string>): Promise<ConfiguredAvdDetails>;
  listConfiguredAvds(config: RuntimeConfig, runningNames?: Set<string>): Promise<ConfiguredAvdDetails[]>;
  getRunningEmulatorAvdName(config: RuntimeConfig, serial: string): Promise<string>;
  isEmulatorBooted(config: RuntimeConfig, serial: string): Promise<boolean>;
  listRunningEmulators(config: RuntimeConfig): Promise<RunningEmulatorDetails[]>;
  checkRequiredEmulatorTools(config: RuntimeConfig): Promise<HostToolAvailability[]>;
  assertRequiredEmulatorTools(config: RuntimeConfig): Promise<void>;
  normalizeEmulatorDataPartitionSize(size: string): string;
  validateAvdName(name: string): void;
  isSystemImageInstalled(config: RuntimeConfig, systemImage: string): Promise<boolean>;
  acceptAndroidSdkLicenses(config: RuntimeConfig): Promise<void>;
  ensureSystemImageInstalled(config: RuntimeConfig, systemImage: string, options: { acceptLicenses: boolean }): Promise<void>;
  createAvd(config: RuntimeConfig, options: CreateAvdOptions): Promise<void>;
  /** Returns once Android has booted. */
  startEmulator(config: RuntimeConfig, options: StartEmulatorOptions): Promise<StartedEmulator>;
  stopEmulator(config: RuntimeConfig, options: { serial: string; lease?: string }): Promise<{ avdName: string; serial: string; stopped: boolean }>;
  /** Every emulator's lease state, also when adb cannot use the emulator. Undefined where leases do not exist. */
  leaseStates(config: RuntimeConfig): Promise<EmulatorLeaseState[] | undefined>;
  /** Ends an emulator's lease and stops the emulator, if it still runs. */
  stopLease(config: RuntimeConfig, lease: string): Promise<{ avdName: string; stopped: boolean }>;
  pinTarget(config: RuntimeConfig, from: { handle: EmulatorHandle } | { lease: string } | { serial: string }): Promise<PinnedTarget>;
  writeDeviceSetting(config: RuntimeConfig, target: PinnedTarget, setting: { namespace: "global"; key: string; value: string }): Promise<unknown>;
  deleteAvd(config: RuntimeConfig, name: string): Promise<void>;
  /** What an agent should do next about this error, when the package knows. */
  errorHint(error: { code?: string; details?: unknown }): string | undefined;
  /** What to do when a lease record claims an emulator that was found running. */
  claimedHint(serial: string): string;
  /** What to do when `name` was not started because it runs; undefined where leases do not exist. */
  alreadyRunningHint(name: string): string | undefined;
}
