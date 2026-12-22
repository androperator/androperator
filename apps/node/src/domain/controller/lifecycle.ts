import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runAdb } from "../../adapters/android-bridge/adbClient.js";
import {
  getActiveSession, getSessionDir, getSessionPath, isDroidSimHardware, READ_HARDWARE, readActiveSession, readSessionCrash, removeActiveSession, writeActiveSession, type ActiveSession, type SessionCrash,
} from "../../adapters/android-bridge/activeSession.js";
import type { RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { requestSession } from "../../adapters/android-bridge/sessionTransport.js";
import { ERROR_CODES, isAndroperatorError } from "../../contracts/errors.js";
import { DEFAULT_OPERATOR_PACKAGE } from "../config/resolveOperatorPackage.js";
import { hasListedPackage } from "../device/grantPermissions.js";
import { checkApkPresence } from "../doctor/checks/readinessChecks.js";
import { resolveDevice } from "../devices/resolveDevice.js";
import { getOperatorPackageApkPath } from "../version/compatibility.js";
import { BOOTSTRAP_CLASS, buildRunnerApk, getRunnerPackage } from "./runnerApk.js";

const PING_TIMEOUT_MS = 3000;
const CLOSE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 50;
export const DEFAULT_START_TIMEOUT_MS = 30_000;

export interface UseUiautomatorOptions {
  app: string;
  activity?: string;
  operatorApk?: string;
  keystore?: string;
  keyAlias?: string;
  timeoutMs?: number;
}

/** Public view of the uiautomator controller. The token stays in its private file. */
export interface UiautomatorStatus {
  deviceId: string;
  controller: "uiautomator";
  app: string;
  runnerPackage: string;
  droidSim: boolean;
  startedAt: string;
}

export interface OperatorStatus {
  deviceId: string;
  controller: "operator";
  operatorPackage: string;
  /** Why the installed Operator cannot be used. This checks the package only; doctor checks the rest. */
  problem?: { code: string; message: string };
}

function summarize({ deviceId, app, runnerPackage, droidSim, startedAt }: ActiveSession): UiautomatorStatus {
  return { deviceId, controller: "uiautomator", app, runnerPackage, droidSim, startedAt };
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function requireFile(path: string, code: string, hint: string): string {
  // SDK tools run in a temporary directory, so relative paths must be fixed here.
  const expanded = resolve(expandHome(path));
  if (!existsSync(expanded)) throw { code, message: `File not found: ${expanded}. ${hint}`, details: { path: expanded } };
  return expanded;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function isSessionResponding(session: ActiveSession): Promise<boolean> {
  try {
    await requestSession(session, undefined, { timeoutMs: PING_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/** Interpret `am instrument -r` output: the runner's address, a failure, or undefined while starting. */
export function parseInstrumentOutput(output: string): { address: string } | { error: string } | undefined {
  const address = output.match(/^INSTRUMENTATION_STATUS: androperatorSession=(\S+)/m);
  if (address) return { address: address[1] };
  const error = output.match(/^INSTRUMENTATION_RESULT: (?:androperatorSessionError|shortMsg|longMsg)=(.*)$/m)
    ?? output.match(/^INSTRUMENTATION_STATUS: Error=(.*)$/m)
    ?? output.match(/^(INSTRUMENTATION_(?:FAILED|ABORTED): .*)$/m)
    ?? output.match(/^((?:java\.lang\.)?SecurityException: .*)$/m);
  if (error) return { error: error[1] };
  return /^INSTRUMENTATION_CODE:/m.test(output) ? { error: "The instrumentation finished before it was ready" } : undefined;
}

export function startFailure(detail: string, app: string) {
  if (/signature/i.test(detail)) {
    return {
      code: ERROR_CODES.CONTROLLER_SIGNATURE_MISMATCH,
      message: `The uiautomator runner is not signed with the same key as ${app}. Pass --keystore with the keystore that signed the installed build. ${detail}`,
    };
  }
  if (/ClassNotFoundException: androperator\.session\./.test(detail)) {
    return {
      code: ERROR_CODES.CONTROLLER_START_FAILED,
      message: "The Operator APK is too old for the uiautomator controller. Run 'androperator operator download' to update it, or pass --operator-apk with a newer one.",
    };
  }
  return { code: ERROR_CODES.CONTROLLER_START_FAILED, message: `The uiautomator controller for ${app} did not start: ${detail}` };
}

async function waitForAddress(logPath: string, pid: number, app: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const alive = isProcessAlive(pid);
    const parsed = parseInstrumentOutput(readFileSync(logPath, "utf8"));
    if (parsed !== undefined) {
      if ("address" in parsed) return parsed.address;
      throw startFailure(parsed.error, app);
    }
    if (!alive) throw startFailure(readFileSync(logPath, "utf8").trim() || "adb exited without output", app);
    if (Date.now() >= deadline) throw startFailure(`not ready within ${timeoutMs}ms`, app);
    await delay(POLL_INTERVAL_MS);
  }
}

async function forward(config: RuntimeConfig, socketName: string): Promise<number> {
  const result = await runAdb(config, ["forward", "tcp:0", `localabstract:${socketName}`]);
  const port = Number(result.stdout.trim());
  if (result.code !== 0 || !Number.isInteger(port) || port <= 0) {
    throw { code: ERROR_CODES.CONTROLLER_START_FAILED, message: `adb forward failed: ${(result.stderr || result.stdout).trim()}` };
  }
  return port;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Starts the app fresh under a new runner, replacing any running or crashed one on the device. */
export async function useUiautomator(config: RuntimeConfig, options: UseUiautomatorOptions): Promise<UiautomatorStatus> {
  const { app } = options;
  const { deviceId } = await resolveDevice(config);
  const device: RuntimeConfig = { ...config, deviceId };

  const operatorApk = requireFile(
    options.operatorApk ?? getOperatorPackageApkPath(config.operatorPackage), ERROR_CODES.OPERATOR_APK_NOT_FOUND,
    "Run 'androperator operator download', or pass --operator-apk.",
  );
  const keystore = requireFile(
    options.keystore ?? "~/.android/debug.keystore", ERROR_CODES.CONTROLLER_RUNNER_BUILD_FAILED,
    "Pass --keystore with the keystore that signed the installed app.",
  );
  const [packages, hardware] = await Promise.all([
    runAdb(device, ["shell", "pm", "list", "packages", app]),
    runAdb(device, READ_HARDWARE),
  ]);
  if (packages.code !== 0) {
    throw { code: ERROR_CODES.DEVICE_SHELL_UNAVAILABLE, message: `Could not list packages on ${deviceId}: ${packages.stderr.trim()}` };
  }
  if (!hasListedPackage(packages.stdout, app)) {
    throw { code: ERROR_CODES.CONTROLLER_START_FAILED, message: `${app} is not installed on ${deviceId}. Install the build you want to test, then retry.` };
  }

  const droidSim = isDroidSimHardware(hardware.stdout);
  const runnerPackage = getRunnerPackage(app);
  const workDir = await mkdtemp(join(tmpdir(), "androperator-session-"));
  try {
    const apk = await buildRunnerApk(device, { app, operatorApk, signing: { keystore, keyAlias: options.keyAlias }, workDir });
    // Stop a running controller only once its replacement is ready, so that a mistake leaves it working.
    const existing = readActiveSession(deviceId);
    if (existing !== undefined) await stopSession(device, existing);
    const install = await runAdb(device, ["install", "-r", "-t", apk], { timeoutMs: 120_000 });
    if (install.code !== 0) throw startFailure(`runner install failed: ${(install.stderr || install.stdout).trim()}`, app);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const token = randomBytes(32).toString("hex");
  // DroidSim shares the host network but cannot forward abstract sockets. Full devices need one,
  // because the runner has only the app's permissions and the app may lack INTERNET.
  const socketName = droidSim ? undefined : `androperator-session-${randomBytes(8).toString("hex")}`;
  const extras = {
    tokenSha256: createHash("sha256").update(token).digest("hex"),
    ...(options.activity === undefined ? {} : { activity: options.activity }),
    ...(socketName === undefined ? {} : { socket: socketName }),
  };
  const command = ["am", "instrument", "-w", "-r",
    ...Object.entries(extras).flatMap(([key, value]) => ["-e", key, shellQuote(value)]),
    `${runnerPackage}/${BOOTSTRAP_CLASS}`].join(" ");

  mkdirSync(getSessionDir(), { recursive: true, mode: 0o700 });
  const logPath = getSessionPath(deviceId, "log");
  const log = openSync(logPath, "w", 0o600);
  // UiAutomation exists only while `am instrument -w` runs, so this adb process outlives the CLI.
  const instrument = config.runner.spawn(config.adbPath, ["-s", deviceId, "shell", command], {
    detached: true, stdio: ["ignore", log, log], env: process.env,
  });
  instrument.on("error", () => {});
  instrument.unref();
  closeSync(log);

  let port: number | undefined;
  try {
    if (instrument.pid === undefined) throw startFailure("adb could not be started", app);
    const address = await waitForAddress(logPath, instrument.pid, app, options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    port = socketName === undefined ? Number(address.slice("tcp:".length)) : await forward(device, socketName);
    const session: ActiveSession = {
      deviceId, app, runnerPackage, port, token, instrumentPid: instrument.pid, droidSim, startedAt: new Date().toISOString(),
      startFlags: Object.entries({
        "--activity": options.activity,
        "--keystore": options.keystore === undefined ? undefined : keystore,
        "--key-alias": options.keyAlias,
        "--operator-apk": operatorApk === getOperatorPackageApkPath(DEFAULT_OPERATOR_PACKAGE) ? undefined : operatorApk,
      }).flatMap(([flag, value]) => value === undefined ? [] : [flag, value]),
    };
    await requestSession(session, undefined, { timeoutMs: PING_TIMEOUT_MS });
    writeActiveSession(session);
    return summarize(session);
  } catch (error) {
    const crash = readSessionCrash(deviceId);
    if (instrument.pid !== undefined && isProcessAlive(instrument.pid)) process.kill(instrument.pid, "SIGTERM");
    await cleanUpDevice(device, { app, runnerPackage, droidSim, port });
    removeActiveSession(deviceId);
    if (crash?.stackTrace !== undefined) {
      throw { code: ERROR_CODES.CONTROLLER_START_FAILED, message: `${app} crashed while the uiautomator controller was starting: ${crash.reason}`, details: { crash } };
    }
    throw error;
  }
}

/** Uninstalling the runner also ends an instrumentation whose host process is gone. */
async function cleanUpDevice(
  config: RuntimeConfig,
  session: Pick<ActiveSession, "app" | "runnerPackage" | "droidSim"> & { port?: number },
): Promise<void> {
  if (!session.droidSim && session.port !== undefined) await runAdb(config, ["forward", "--remove", `tcp:${session.port}`]);
  await runAdb(config, ["uninstall", session.runnerPackage]);
}

async function stopSession(config: RuntimeConfig, session: ActiveSession): Promise<void> {
  try {
    await requestSession(session, { type: "close" }, { timeoutMs: CLOSE_TIMEOUT_MS });
  } catch (error) {
    // The runner may already be gone. The remaining cleanup still applies.
    if (!isAndroperatorError(error)) throw error;
  }
  const deadline = Date.now() + CLOSE_TIMEOUT_MS;
  while (isProcessAlive(session.instrumentPid) && Date.now() < deadline) await delay(POLL_INTERVAL_MS);
  await cleanUpDevice({ ...config, deviceId: session.deviceId }, session);
  removeActiveSession(session.deviceId);
}

async function locate(config: RuntimeConfig): Promise<{ deviceId: string; session: ActiveSession | undefined }> {
  // An explicit serial may name a device that has since disconnected but still has a recorded controller.
  const recorded = getActiveSession(config);
  if (recorded !== undefined) return { deviceId: recorded.deviceId, session: recorded };
  const { deviceId } = await resolveDevice(config);
  return { deviceId, session: readActiveSession(deviceId) };
}

async function getOperatorStatus(config: RuntimeConfig, deviceId: string): Promise<OperatorStatus> {
  const check = await checkApkPresence({ ...config, deviceId });
  return {
    deviceId, controller: "operator", operatorPackage: config.operatorPackage,
    ...(check.status === "fail" && check.code !== undefined
      ? { problem: { code: check.code, message: [check.summary, check.detail].filter(Boolean).join(" ") } } : {}),
  };
}

export async function useOperator(config: RuntimeConfig): Promise<OperatorStatus & { stoppedApp?: string }> {
  const { deviceId, session } = await locate(config);
  if (session !== undefined) await stopSession(config, session);
  return { ...await getOperatorStatus(config, deviceId), ...(session === undefined ? {} : { stoppedApp: session.app }) };
}

export async function getControllerStatus(
  config: RuntimeConfig,
): Promise<OperatorStatus | (UiautomatorStatus & { responding: boolean; crash?: SessionCrash })> {
  const { deviceId, session } = await locate(config);
  if (session === undefined) return getOperatorStatus(config, deviceId);
  const responding = await isSessionResponding(session);
  const crash = responding ? undefined : readSessionCrash(deviceId);
  return { ...summarize(session), responding, ...(crash === undefined ? {} : { crash }) };
}
