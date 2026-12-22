import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ERROR_CODES } from "../../contracts/errors.js";
import type { RuntimeConfig } from "./runtimeConfig.js";

/** An instrumentation session that replaces the installed Operator for one device while it is open. */
export interface ActiveSession {
  deviceId: string;
  app: string;
  runnerPackage: string;
  /** Host loopback port reaching the runner, directly or through `adb forward`. */
  port: number;
  token: string;
  /** Host `adb shell am instrument -w` process that keeps the instrumentation alive. */
  instrumentPid: number;
  /** DroidSim runs one app process with no launcher, so home and recents do not exist. */
  droidSim: boolean;
  openedAt: string;
}

export function getSessionDir(): string {
  const directory = process.env.ANDROPERATOR_SESSION_DIR;
  if (directory === undefined) return join(homedir(), ".androperator", "sessions");
  if (directory.trim() === "") {
    throw { code: ERROR_CODES.EXECUTION_VALIDATION_FAILED, message: "ANDROPERATOR_SESSION_DIR must not be blank" };
  }
  return directory;
}

/** Path stem for a device's session files. Serials such as host:port are not safe file names. */
export function getSessionPath(deviceId: string, extension: "json" | "log"): string {
  return join(getSessionDir(), `${encodeURIComponent(deviceId)}.${extension}`);
}

export function readActiveSession(deviceId: string): ActiveSession | undefined {
  try {
    return JSON.parse(readFileSync(getSessionPath(deviceId, "json"), "utf8")) as ActiveSession;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function getActiveSession(config: Pick<RuntimeConfig, "deviceId">): ActiveSession | undefined {
  return config.deviceId === undefined ? undefined : readActiveSession(config.deviceId);
}

export function writeActiveSession(session: ActiveSession): void {
  mkdirSync(getSessionDir(), { recursive: true, mode: 0o700 });
  writeFileSync(getSessionPath(session.deviceId, "json"), `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
}

export function removeActiveSession(deviceId: string): void {
  rmSync(getSessionPath(deviceId, "json"), { force: true });
  rmSync(getSessionPath(deviceId, "log"), { force: true });
}

export const READ_HARDWARE = ["shell", "getprop", "ro.hardware"];

/** DroidSim runs a single app, so it can only be driven through a session. */
export function isDroidSimHardware(hardware: string): boolean {
  return hardware.trim() === "droidsim";
}
