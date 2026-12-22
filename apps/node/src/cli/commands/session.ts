import { getDefaultRuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import type { Logger } from "../../adapters/logger.js";
import { closeSession, getSessionStatus, openSession, type OpenSessionOptions } from "../../domain/session/lifecycle.js";
import { formatError, formatSuccess, type OutputOptions } from "../output.js";

interface SessionCommandOptions {
  format: OutputOptions["format"];
  deviceId?: string;
  operatorPackage?: string;
  logger?: Logger;
}

async function report(options: SessionCommandOptions, run: (config: ReturnType<typeof getDefaultRuntimeConfig>) => Promise<object>): Promise<string> {
  const config = getDefaultRuntimeConfig({
    deviceId: options.deviceId,
    operatorPackage: options.operatorPackage,
    adbPath: process.env.ADB_PATH,
    logger: options.logger,
  });
  try {
    return formatSuccess({ ok: true, session: await run(config) }, options);
  } catch (error) {
    process.exitCode = 1;
    return formatError(error, options);
  }
}

export function cmdSessionOpen(options: SessionCommandOptions & OpenSessionOptions): Promise<string> {
  return report(options, config => openSession(config, options));
}

export function cmdSessionClose(options: SessionCommandOptions): Promise<string> {
  return report(options, closeSession);
}

export function cmdSessionStatus(options: SessionCommandOptions): Promise<string> {
  return report(options, getSessionStatus);
}
