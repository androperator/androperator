import { join } from "node:path";
import { formatCommandLine, runAdb } from "../android-bridge/adbClient.js";
import type { RuntimeConfig } from "../android-bridge/runtimeConfig.js";
import type { EmulatorBackend } from "./contracts.js";
import { resolveEmulatorPackage } from "./packageSource.js";

const source = resolveEmulatorPackage();
const emulator: typeof import("@androperator/emulator") = await import(source.entry);

const packageCli = formatCommandLine(process.execPath, [join(source.root, "dist/cli.js")]);

/** The ADB server that `adb` itself would use. The package validates it. */
export function adbEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ADB_SERVER_SOCKET) return env.ADB_SERVER_SOCKET;
  const host = env.ANDROID_ADB_SERVER_ADDRESS || "localhost";
  return `tcp:${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${env.ANDROID_ADB_SERVER_PORT || "5037"}`;
}

/** The package calls the address it was given ADB_SERVER_SOCKET. Name the variable that really set it. */
function namingEndpoint<A extends unknown[], R>(run: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await run(...args);
    } catch (error) {
      const { message, details } = error as { message?: string; details?: { source?: string } };
      const source = ["ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"].filter((name) => process.env[name]).join(" or ");
      if (details?.source !== "ADB_SERVER_SOCKET" || process.env.ADB_SERVER_SOCKET || !source) throw error;
      throw { ...(error as object), message: message?.replaceAll("ADB_SERVER_SOCKET", source), details: { ...details, source } };
    }
  };
}

/** Retain consumer SDK paths, injected runner, serial routing and structured ADB diagnostics. */
function sharedRuntime(config: RuntimeConfig): import("@androperator/emulator").RuntimeConfig {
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
  createAvd: namingEndpoint((config, options) => emulator.createAvd(sharedRuntime(config), options)),
  startEmulator: namingEndpoint((config, options) => emulator.startEmulator(sharedRuntime(config), options)),
  stopEmulator: namingEndpoint((config, options) => emulator.stopEmulator(sharedRuntime(config), options)),
  pinTarget: namingEndpoint((config, from) => emulator.pinTarget(sharedRuntime(config), from)),
  writeDeviceSetting: namingEndpoint((config, target, setting) => emulator.writeDeviceSetting(sharedRuntime(config), target, setting)),
  deleteAvd: namingEndpoint((config, name) => emulator.deleteAvd(sharedRuntime(config), name)),
  errorHint: (error) => emulator.errorHint(error, packageCli),
  alreadyRunningHint: (name) => emulator.leaseSupport().supported
    ? `If you hold its lease, run \`androperator emulator start ${name} --lease ID\`; it stays running. Otherwise someone may be using it, so leave it alone: \`${packageCli} lease status\` shows who holds it, and \`${packageCli} lease acquire --purpose P\` gets you a free one.`
    : undefined,
};
