import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runAdb } from "../../adapters/android-bridge/adbClient.js";
import {
  getSessionDir, getSessionPath, isDroidSimHardware, READ_HARDWARE, readActiveSession, readSessionCrash, removeActiveSession, writeActiveSession, type ActiveSession, type SessionCrash,
} from "../../adapters/android-bridge/activeSession.js";
import type { RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { requestSession } from "../../adapters/android-bridge/sessionTransport.js";
import { ERROR_CODES, isAndroperatorError } from "../../contracts/errors.js";
import { hasListedPackage } from "../device/grantPermissions.js";
import { resolveDevice } from "../devices/resolveDevice.js";
import { getOperatorPackageApkPath } from "../version/compatibility.js";
import { BOOTSTRAP_CLASS, buildRunnerApk, getRunnerPackage } from "./runnerApk.js";

const PING_TIMEOUT_MS = 3000;
const CLOSE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 50;
export const DEFAULT_OPEN_TIMEOUT_MS = 30_000;

export interface OpenSessionOptions {
  app: string;
  activity?: string;
  operatorApk?: string;
  keystore?: string;
  keyAlias?: string;
  timeoutMs?: number;
}

/** Public view of a session. The token stays in the private session file. */
export interface SessionSummary {
  deviceId: string;
  app: string;
  runnerPackage: string;
  droidSim: boolean;
  openedAt: string;
}

function summarize({ deviceId, app, runnerPackage, droidSim, openedAt }: ActiveSession): SessionSummary {
  return { deviceId, app, runnerPackage, droidSim, openedAt };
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

export function openFailure(detail: string, app: string) {
  if (/signature/i.test(detail)) {
    return {
      code: ERROR_CODES.SESSION_SIGNATURE_MISMATCH,
      message: `The session runner is not signed with the same key as ${app}. Pass --keystore with the keystore that signed the installed build. ${detail}`,
    };
  }
  if (/ClassNotFoundException: androperator\.session\./.test(detail)) {
    return {
      code: ERROR_CODES.SESSION_OPEN_FAILED,
      message: "The Operator APK is too old for app sessions. Run 'androperator operator download' to update it, or pass --operator-apk with a newer one.",
    };
  }
  return { code: ERROR_CODES.SESSION_OPEN_FAILED, message: `The session for ${app} did not start: ${detail}` };
}

async function waitForAddress(logPath: string, pid: number, app: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const alive = isProcessAlive(pid);
    const parsed = parseInstrumentOutput(readFileSync(logPath, "utf8"));
    if (parsed !== undefined) {
      if ("address" in parsed) return parsed.address;
      throw openFailure(parsed.error, app);
    }
    if (!alive) throw openFailure(readFileSync(logPath, "utf8").trim() || "adb exited without output", app);
    if (Date.now() >= deadline) throw openFailure(`not ready within ${timeoutMs}ms`, app);
    await delay(POLL_INTERVAL_MS);
  }
}

async function forward(config: RuntimeConfig, socketName: string): Promise<number> {
  const result = await runAdb(config, ["forward", "tcp:0", `localabstract:${socketName}`]);
  const port = Number(result.stdout.trim());
  if (result.code !== 0 || !Number.isInteger(port) || port <= 0) {
    throw { code: ERROR_CODES.SESSION_OPEN_FAILED, message: `adb forward failed: ${(result.stderr || result.stdout).trim()}` };
  }
  return port;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function openSession(config: RuntimeConfig, options: OpenSessionOptions): Promise<SessionSummary> {
  const { app } = options;
  const { deviceId } = await resolveDevice(config);
  const device: RuntimeConfig = { ...config, deviceId };

  const existing = readActiveSession(deviceId);
  if (existing !== undefined) {
    throw {
      code: ERROR_CODES.SESSION_ALREADY_OPEN,
      message: `A session for ${existing.app} is already recorded on ${deviceId}. Close it with 'androperator session close --device ${deviceId}'.`,
      details: summarize(existing),
    };
  }

  const operatorApk = requireFile(
    options.operatorApk ?? getOperatorPackageApkPath(config.operatorPackage), ERROR_CODES.OPERATOR_APK_NOT_FOUND,
    "Run 'androperator operator download', or pass --operator-apk.",
  );
  const keystore = requireFile(
    options.keystore ?? "~/.android/debug.keystore", ERROR_CODES.SESSION_RUNNER_BUILD_FAILED,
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
    throw { code: ERROR_CODES.SESSION_OPEN_FAILED, message: `${app} is not installed on ${deviceId}. Install the build you want to test, then retry.` };
  }

  const droidSim = isDroidSimHardware(hardware.stdout);
  const runnerPackage = getRunnerPackage(app);
  const workDir = await mkdtemp(join(tmpdir(), "androperator-session-"));
  try {
    const apk = await buildRunnerApk(device, { app, operatorApk, signing: { keystore, keyAlias: options.keyAlias }, workDir });
    const install = await runAdb(device, ["install", "-r", "-t", apk], { timeoutMs: 120_000 });
    if (install.code !== 0) throw openFailure(`runner install failed: ${(install.stderr || install.stdout).trim()}`, app);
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
    if (instrument.pid === undefined) throw openFailure("adb could not be started", app);
    const address = await waitForAddress(logPath, instrument.pid, app, options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS);
    port = socketName === undefined ? Number(address.slice("tcp:".length)) : await forward(device, socketName);
    const session: ActiveSession = {
      deviceId, app, runnerPackage, port, token, instrumentPid: instrument.pid, droidSim, openedAt: new Date().toISOString(),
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
      throw { code: ERROR_CODES.SESSION_OPEN_FAILED, message: `${app} crashed while the session was opening: ${crash.reason}`, details: { crash } };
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

export async function closeSession(config: RuntimeConfig): Promise<SessionSummary> {
  const session = await requireSession(config);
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
  return summarize(session);
}

export async function getSessionStatus(config: RuntimeConfig): Promise<SessionSummary & { responding: boolean; crash?: SessionCrash }> {
  const session = await requireSession(config);
  const responding = await isSessionResponding(session);
  const crash = responding ? undefined : readSessionCrash(session.deviceId);
  return { ...summarize(session), responding, ...(crash === undefined ? {} : { crash }) };
}

async function requireSession(config: RuntimeConfig): Promise<ActiveSession> {
  // An explicit serial may name a device that has since disconnected but still has a session record.
  const deviceId = config.deviceId ?? (await resolveDevice(config)).deviceId;
  const session = readActiveSession(deviceId);
  if (session === undefined) {
    throw { code: ERROR_CODES.SESSION_NOT_FOUND, message: `No session is open on ${deviceId}. Start one with 'androperator session open <package> --device ${deviceId}'.` };
  }
  return session;
}
