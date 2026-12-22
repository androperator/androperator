import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { ERROR_CODES } from "../../contracts/errors.js";
import { readSessionCrash, type ActiveSession } from "./activeSession.js";

const ATTACHED_LINE = "I/AndroperatorSession: attached";
const SCREENSHOT_PREFIX = "I/AndroperatorSession: [Androperator-Session-Screenshot] ";

type SessionRequest = { type: "execute"; payload: string } | { type: "screenshot" } | { type: "close" };

function attach(session: Pick<ActiveSession, "port" | "token">): Socket {
  const socket = connect({ host: "127.0.0.1", port: session.port });
  socket.write(`${JSON.stringify({ token: session.token })}\n`);
  return socket;
}

export function sessionNotRunningError(session: Pick<ActiveSession, "deviceId" | "app">, cause: string) {
  const crash = readSessionCrash(session.deviceId);
  if (crash !== undefined) {
    return {
      code: ERROR_CODES.SESSION_NOT_RUNNING,
      message: `${session.app} stopped on ${session.deviceId}: ${crash.reason.replace(/\.$/, "")}. ` +
        (crash.stackTrace === undefined ? "" : `Run 'androperator session status --device ${session.deviceId}' for the stack trace. `) +
        `To continue, run 'androperator session close --device ${session.deviceId}', then open it again.`,
    };
  }
  return {
    code: ERROR_CODES.SESSION_NOT_RUNNING,
    message: `The session for ${session.app} on ${session.deviceId} is not responding: ${cause}. ` +
      `Run 'androperator session close --device ${session.deviceId}', then open it again.`,
  };
}

/**
 * Runner output shaped like the `adb logcat` child process it replaces, so the result reader
 * applies the same readiness, correlation and envelope handling to both transports.
 */
export function spawnSessionReader(session: ActiveSession) {
  const socket = attach(session);
  let failed = false;
  const reader = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: socket,
    stderr: null,
    kill: () => {
      socket.destroy();
      return true;
    },
  });
  socket.on("error", (error) => {
    failed = true;
    reader.emit("error", error);
  });
  socket.on("close", () => reader.emit("close", failed ? 1 : 0, null));
  return reader;
}

/**
 * Send one request on its own connection and return the lines the runner sent before `until`
 * matched, or before it closed the connection when `until` is omitted.
 */
export async function requestSession(
  session: Pick<ActiveSession, "deviceId" | "app" | "port" | "token">,
  request: SessionRequest | undefined,
  options: { timeoutMs: number; signal?: AbortSignal; until?: (line: string) => boolean },
): Promise<string> {
  const socket = attach(session);
  return new Promise((resolve, reject) => {
    let pending = "";
    let attached = false;
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      finish();
    };
    const fail = (cause: string) => settle(() => reject(sessionNotRunningError(session, cause)));
    const onAbort = () => fail("the request was cancelled");
    const timer = setTimeout(() => fail(`no reply within ${options.timeoutMs}ms`), options.timeoutMs);
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!attached) {
          if (line !== ATTACHED_LINE) return fail("unexpected handshake");
          attached = true;
          if (request === undefined) return settle(() => resolve(line));
          socket.write(`${JSON.stringify(request)}\n`);
          // Half-close tells the runner no more requests follow. It replies, then closes.
          if (options.until === undefined) socket.end();
        } else if (options.until?.(line)) {
          return settle(() => resolve(line));
        }
      }
    });
    socket.on("error", (error) => fail(error.message));
    socket.on("close", () => {
      if (attached && options.until === undefined) settle(() => resolve(""));
      else fail(attached ? "connection closed before a reply" : "connection refused");
    });
  });
}

export async function captureSessionScreenshot(
  session: ActiveSession,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<Buffer | undefined> {
  const line = await requestSession(session, { type: "screenshot" }, {
    ...options,
    until: candidate => candidate.startsWith(SCREENSHOT_PREFIX),
  });
  const encoded = line.slice(SCREENSHOT_PREFIX.length);
  return encoded === "" ? undefined : Buffer.from(encoded, "base64");
}
