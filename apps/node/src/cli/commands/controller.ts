import { getDefaultRuntimeConfig, type RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import type { Logger } from "../../adapters/logger.js";
import { getControllerStatus, useOperator, useUiautomator, type UseUiautomatorOptions } from "../../domain/controller/lifecycle.js";
import { formatError, formatSuccess, type OutputOptions } from "../output.js";

interface ControllerCommandOptions {
  format: OutputOptions["format"];
  deviceId?: string;
  operatorPackage?: string;
  logger?: Logger;
}

async function report(options: ControllerCommandOptions, run: (config: RuntimeConfig) => Promise<object>): Promise<string> {
  const config = getDefaultRuntimeConfig({
    deviceId: options.deviceId,
    operatorPackage: options.operatorPackage,
    adbPath: process.env.ADB_PATH,
    logger: options.logger,
  });
  try {
    return formatSuccess({ ok: true, ...await run(config) }, options);
  } catch (error) {
    process.exitCode = 1;
    return formatError(error, options);
  }
}

export function cmdControllerUseUiautomator(options: ControllerCommandOptions & UseUiautomatorOptions): Promise<string> {
  return report(options, config => useUiautomator(config, options));
}

export function cmdControllerUseOperator(options: ControllerCommandOptions): Promise<string> {
  return report(options, useOperator);
}

export function cmdControllerStatus(options: ControllerCommandOptions): Promise<string> {
  return report(options, getControllerStatus);
}
