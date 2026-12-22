import { join } from "node:path";
import { formatCommandLine, runAdb } from "../android-bridge/adbClient.js";
import type { RuntimeConfig } from "../android-bridge/runtimeConfig.js";
import type { EmulatorBackend } from "./contracts.js";
import { resolveEmulatorPackage } from "./packageSource.js";

const source = resolveEmulatorPackage();
const emulator: typeof import("@androperator/device-manager") = await import(source.entry);

const packageCli = formatCommandLine(process.execPath, [join(source.root, "dist/cli.js")]);

/** The ADB server that `adb` itself would use. The package validates it. */
export function adbEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ADB_SERVER_SOCKET) return env.ADB_SERVER_SOCKET;
  const host = env.ANDROID_ADB_SERVER_ADDRESS || "localhost";
  return `tcp:${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${env.ANDROID_ADB_SERVER_PORT || "5037"}`;
}

/** Retain consumer SDK paths, injected runner, serial routing and structured ADB diagnostics. */
function sharedRuntime(config: RuntimeConfig): import("@androperator/device-manager").RuntimeConfig {
  return {
    ...config,
    adbEndpoint: adbEndpoint(),
    adb: (args, options) => {
      const hasSerial = args[0] === "-s";
      return runAdb(
        { ...config, deviceId: hasSerial ? args[1] : undefined },
        hasSerial ? args.slice(2) : args,
        options,
      );
    },
  };
}

export const packageEmulatorBackend: EmulatorBackend = {
  getAvdRoot: emulator.getAvdRoot,
  inspectConfiguredAvd: emulator.inspectConfiguredAvd,
  listConfiguredAvds: (config, names) => emulator.listConfiguredAvds(sharedRuntime(config), names),
  getRunningEmulatorAvdName: (config, serial) => emulator.getRunningEmulatorAvdName(sharedRuntime(config), serial),
  isEmulatorBooted: (config, serial) => emulator.isEmulatorBooted(sharedRuntime(config), serial),
  listRunningEmulators: (config) => emulator.listRunningEmulators(sharedRuntime(config)),
  checkRequiredEmulatorTools: (config) => emulator.checkRequiredEmulatorTools(sharedRuntime(config)),
  assertRequiredEmulatorTools: (config) => emulator.assertRequiredEmulatorTools(sharedRuntime(config)),
  normalizeEmulatorDataPartitionSize: emulator.normalizeEmulatorDataPartitionSize,
  validateAvdName: emulator.validateAvdName,
  isSystemImageInstalled: (config, image) => emulator.isSystemImageInstalled(sharedRuntime(config), image),
  acceptAndroidSdkLicenses: (config) => emulator.acceptAndroidSdkLicenses(sharedRuntime(config)),
  ensureSystemImageInstalled: (config, image, options) => emulator.ensureSystemImageInstalled(sharedRuntime(config), image, options),
  createAvd: (config, options) => emulator.createAvd(sharedRuntime(config), options),
  startEmulator: (config, options) => emulator.startEmulator(sharedRuntime(config), options),
  stopEmulator: (config, options) => emulator.stopEmulator(sharedRuntime(config), options),
  pinTarget: (config, from) => emulator.pinTarget(sharedRuntime(config), from),
  writeDeviceSetting: (config, target, setting) => emulator.writeDeviceSetting(sharedRuntime(config), target, setting),
  deleteAvd: (config, name) => emulator.deleteAvd(sharedRuntime(config), name),
  errorHint: (error) => emulator.errorHint(error, packageCli),
};
