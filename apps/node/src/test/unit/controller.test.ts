import "../support/noRealDevices.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getController, getSessionPath, readSessionCrash, writeActiveSession, type ActiveSession } from "../../adapters/android-bridge/activeSession.js";
import { broadcastAgentCommand } from "../../adapters/android-bridge/broadcastAgentCommand.js";
import { waitForResultEnvelope } from "../../adapters/android-bridge/logcatResultReader.js";
import { getDefaultRuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { captureSessionScreenshot, requestSession } from "../../adapters/android-bridge/sessionTransport.js";
import type { Execution, ExecutionAction } from "../../contracts/execution.js";
import { checkApkPresence, checkVersionCompatibility, runHandshake } from "../../domain/doctor/checks/readinessChecks.js";
import { getControllerStatus, parseInstrumentOutput, startFailure, useOperator } from "../../domain/controller/lifecycle.js";
import { buildRunnerManifest, getRunnerPackage } from "../../domain/controller/runnerApk.js";
import { runExecution } from "../../domain/executions/runExecution.js";
import { findUnsupportedSessionAction } from "../../domain/controller/actionSupport.js";

const directory = mkdtempSync(join(tmpdir(), "androperator-controller-test-"));
process.env.ANDROPERATOR_CONTROLLER_DIR = directory;
const deviceId = "127.0.0.1:5570";
const session: ActiveSession = {
  deviceId, app: "com.example.app", runnerPackage: "com.androperator.session.com.example.app", port: 0,
  token: "secret-token", instrumentPid: 1, droidSim: true, startedAt: "2026-01-01T00:00:00.000Z",
  startFlags: ["--keystore", "/keys/my app.jks"],
};
const execution = (action: Omit<ExecutionAction, "id">): Execution => ({
  commandId: "c", taskId: "t", source: "test", expectedFormat: "android-ui-automator", timeoutMs: 1000,
  actions: [{ id: "a", ...action }],
});
const servers: Server[] = [];

/** Speaks the runner's side of the protocol: token first, then every client sees every line. */
async function startRunner(onRequest: (request: { type: string; payload?: string }, broadcast: (line: string) => void) => void) {
  const clients = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    let buffered = "";
    let attached = false;
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
    socket.on("end", () => socket.end());
    socket.on("data", chunk => {
      const lines = (buffered + chunk).split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const message = JSON.parse(line);
        if (!attached) {
          if (message.token !== session.token) {
            socket.destroy();
            return;
          }
          attached = true;
          clients.add(socket);
          socket.write("I/AndroperatorSession: attached\n");
        } else {
          onRequest(message, text => clients.forEach(client => client.write(`${text}\n`)));
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { ...session, port: (server.address() as AddressInfo).port };
}

afterEach(() => {
  servers.splice(0).forEach(server => server.close());
  rmSync(getSessionPath(deviceId, "json"), { force: true });
  rmSync(getSessionPath(deviceId, "log"), { force: true });
});
after(() => rmSync(directory, { recursive: true, force: true }));

function run(config = getDefaultRuntimeConfig({ deviceId })) {
  config.runner = { ...config.runner, run: () => { throw new Error("adb must not run"); }, spawn: () => { throw new Error("adb must not run"); } };
  const payload = '{"commandId":"c1","text":"it\'s $HOME"}';
  return waitForResultEnvelope(config, { commandId: "c1", taskId: "t1", timeoutMs: 2000 }, async begin => {
    begin();
    return broadcastAgentCommand(config, payload);
  });
}

describe("uiautomator transport", () => {
  it("carries a command and its result over the runner connection instead of adb", async () => {
    let received: string | undefined;
    writeActiveSession(await startRunner((request, broadcast) => {
      received = request.payload;
      broadcast('I/Other: [Androperator-Result] {"commandId":"other","taskId":"t","status":"success","stepResults":[],"error":null}');
      broadcast('I/Result: [Androperator-Result] {"commandId":"c1","taskId":"t1","status":"success","stepResults":[],"error":null}');
    }));
    const result = await run();
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.envelope.commandId, "c1");
    assert.equal(received, '{"commandId":"c1","text":"it\'s $HOME"}');
  });

  it("reports a runner that is gone instead of falling back to the installed Operator", async () => {
    const gone = await startRunner(() => {});
    await new Promise(resolve => servers.splice(0)[0].close(resolve));
    writeActiveSession(gone);
    const result = await run();
    assert.ok(!result.ok && "code" in result);
    assert.equal(result.code, "CONTROLLER_NOT_RUNNING");
  });

  it("reports a runner that ends before returning a result", async () => {
    writeActiveSession(await startRunner(() => servers[0].emit("drop")));
    const sockets = new Set<Socket>();
    servers[0].on("connection", socket => sockets.add(socket));
    servers[0].on("drop", () => sockets.forEach(socket => socket.destroy()));
    const result = await run();
    assert.ok(!result.ok && "code" in result, JSON.stringify(result));
    assert.equal(result.code, "CONTROLLER_NOT_RUNNING");
  });

  it("rejects a wrong token", async () => {
    const runner = await startRunner(() => {});
    await assert.rejects(requestSession({ ...runner, token: "wrong" }, undefined, { timeoutMs: 1000 }), { code: "CONTROLLER_NOT_RUNNING" });
  });

  it("decodes a screenshot and distinguishes a refused capture", async () => {
    const replies = [Buffer.from("png").toString("base64"), ""];
    const runner = await startRunner((_request, broadcast) =>
      broadcast(`I/AndroperatorSession: [Androperator-Session-Screenshot] ${replies.shift()}`));
    assert.deepEqual(await captureSessionScreenshot(runner, { timeoutMs: 1000 }), Buffer.from("png"));
    assert.equal(await captureSessionScreenshot(runner, { timeoutMs: 1000 }), undefined);
  });

  it("keeps the controller file private", () => {
    writeActiveSession(session);
    assert.equal(statSync(getSessionPath(deviceId, "json")).mode & 0o777, 0o600);
  });
});

describe("app crash under uiautomator", () => {
  const trace = 'java.lang.IllegalStateException: bad "state"\n\tat com.example.Main(Main.kt:1)\nCaused by: java.io.IOException: disk\n';
  const started = "INSTRUMENTATION_STATUS: androperatorSession=tcp:5123\nINSTRUMENTATION_STATUS_CODE: 0\n";
  const ended = "INSTRUMENTATION_RESULT: shortMsg=Process crashed.\nINSTRUMENTATION_CODE: 0\n";
  const log = (text: string) => writeFileSync(getSessionPath(deviceId, "log"), text);
  const goneRunner = async () => {
    const gone = await startRunner(() => {});
    await new Promise(resolve => servers.splice(0)[0].close(resolve));
    writeActiveSession(gone);
  };

  it("names the exception in the next command and gives the stack trace in status", async () => {
    await goneRunner();
    log(`${started}INSTRUMENTATION_STATUS: androperatorSessionCrash=${JSON.stringify(trace)}\nINSTRUMENTATION_STATUS_CODE: 0\n${ended}`);
    const result = await run();
    assert.ok(!result.ok && "code" in result && "error" in result);
    assert.equal(result.code, "CONTROLLER_NOT_RUNNING");
    assert.match(String(result.error), /com\.example\.app stopped .*IllegalStateException: bad "state" \(caused by java\.io\.IOException: disk\)\. For the stack trace, first run 'androperator controller status --device 127\.0\.0\.1:5570'\. .*: androperator controller use uiautomator com\.example\.app --device 127\.0\.0\.1:5570 --keystore "\/keys\/my app\.jks"$/);
    const status = await getControllerStatus(getDefaultRuntimeConfig({ deviceId }));
    assert.ok(status.controller === "uiautomator");
    assert.equal(status.responding, false);
    assert.deepEqual(status.crash, { reason: 'java.lang.IllegalStateException: bad "state" (caused by java.io.IOException: disk)', stackTrace: trace.trimEnd() });
  });

  it("does not repeat a root cause that the exception already names", () => {
    const wrapped = "java.lang.RuntimeException: Unable to start: java.io.IOException: disk\nCaused by: java.io.IOException: disk";
    log(`INSTRUMENTATION_STATUS: androperatorSessionCrash=${JSON.stringify(wrapped)}\n`);
    assert.equal(readSessionCrash(deviceId)?.reason, "java.lang.RuntimeException: Unable to start: java.io.IOException: disk");
  });

  it("falls back to Android's description when no exception was reported", () => {
    log(started + ended);
    assert.deepEqual(readSessionCrash(deviceId), { reason: "Process crashed." });
  });

  it("reports no crash while the app runs or when there is no log", () => {
    assert.equal(readSessionCrash(deviceId), undefined);
    log(started);
    assert.equal(readSessionCrash(deviceId), undefined);
  });

  it("ignores a crash line that is still being written", () => {
    log(`${started}INSTRUMENTATION_STATUS: androperatorSessionCrash="java.lang.Ill`);
    assert.equal(readSessionCrash(deviceId), undefined);
  });
});

describe("doctor under uiautomator", () => {
  it("does not require an installed Operator", async () => {
    writeActiveSession(session);
    const config = getDefaultRuntimeConfig({ deviceId });
    config.runner = { ...config.runner, run: () => { throw new Error("adb must not run"); } };
    assert.equal((await checkApkPresence(config)).status, "pass");
    assert.equal((await checkVersionCompatibility(config)).status, "pass");
  });

  it("reports the code when the runner is gone", async () => {
    const config = getDefaultRuntimeConfig({ deviceId });
    config.runner = { ...config.runner, run: async () => ({ code: 0, stdout: "", stderr: "" }) };
    const result = await runHandshake(config, async () => ({ ok: false, code: "CONTROLLER_NOT_RUNNING", error: "gone" }));
    assert.equal(result.status, "fail");
    assert.equal(result.code, "CONTROLLER_NOT_RUNNING");
  });
});

describe("DroidSim without uiautomator", () => {
  const check = (hardware: { code: number; stdout: string }) => {
    const config = getDefaultRuntimeConfig({ deviceId });
    config.runner = {
      ...config.runner,
      run: async (_command, args) => args.includes("ro.hardware") ? { ...hardware, stderr: "" } : { code: 0, stdout: "", stderr: "" },
    };
    return checkApkPresence(config);
  };

  it("asks for uiautomator instead of an Operator install", async () => {
    const result = await check({ code: 0, stdout: "droidsim\n" });
    assert.equal(result.status, "fail");
    assert.equal(result.code, "CONTROLLER_REQUIRED");
    assert.match(result.detail ?? "", /androperator controller use uiautomator <package> --device 127\.0\.0\.1:5570/);
    assert.doesNotMatch(JSON.stringify(result), /operator setup/);
  });

  for (const [label, hardware] of [
    ["another target", { code: 0, stdout: "ranchu\n" }],
    ["a target whose hardware cannot be read", { code: 1, stdout: "" }],
  ] as const) {
    it(`still asks to install the Operator on ${label}`, async () => {
      assert.equal((await check(hardware)).code, "OPERATOR_NOT_INSTALLED");
    });
  }
});

describe("uiautomator action support", () => {
  for (const [label, action] of [
    ["toast", { type: "show_toast" }],
    ["notification dismissal", { type: "dismiss_notification" }],
    ["wallpaper", { type: "set_wallpaper" }],
    ["closing the app under test", { type: "close_app", params: { applicationId: session.app } }],
    ["home on DroidSim", { type: "press_key", params: { key: "home" } }],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.equal(findUnsupportedSessionAction(session, execution(action))?.code, "CONTROLLER_ACTION_UNSUPPORTED");
    });
  }
  for (const [label, action, droidSim] of [
    ["back", { type: "press_key", params: { key: "back" } }, true],
    ["home on a full device", { type: "press_key", params: { key: "home" } }, false],
    ["closing another app", { type: "close_app", params: { applicationId: "com.example.other" } }, true],
    ["click", { type: "click" }, true],
  ] as const) {
    it(`allows ${label}`, () => {
      assert.equal(findUnsupportedSessionAction({ ...session, droidSim }, execution(action)), undefined);
    });
  }
});

describe("uiautomator runner", () => {
  it("targets the requested app from its own package", () => {
    const manifest = buildRunnerManifest("com.example.app");
    assert.match(manifest, /package="com\.androperator\.session\.com\.example\.app"/);
    assert.match(manifest, /android:targetPackage="com\.example\.app"/);
    assert.equal(getRunnerPackage("com.example.app"), "com.androperator.session.com.example.app");
  });

  it("reads readiness and failures from am instrument output", () => {
    assert.equal(parseInstrumentOutput(""), undefined);
    assert.equal(parseInstrumentOutput("INSTRUMENTATION_STATUS: other=1\n"), undefined);
    assert.deepEqual(parseInstrumentOutput("INSTRUMENTATION_STATUS: androperatorSession=tcp:5123\nINSTRUMENTATION_STATUS_CODE: 0\n"), { address: "tcp:5123" });
    assert.deepEqual(parseInstrumentOutput("INSTRUMENTATION_RESULT: androperatorSessionError=boom\nINSTRUMENTATION_CODE: 1\n"), { error: "boom" });
    assert.deepEqual(parseInstrumentOutput("INSTRUMENTATION_RESULT: shortMsg=Process crashed.\nINSTRUMENTATION_CODE: 0\n"), { error: "Process crashed." });
    assert.deepEqual(parseInstrumentOutput("INSTRUMENTATION_CODE: 0\n"), { error: "The instrumentation finished before it was ready" });
  });

  it("explains an Operator APK that predates the controller", () => {
    const failure = startFailure("java.lang.ClassNotFoundException: androperator.session.SessionRuntime", "com.example.app");
    assert.equal(failure.code, "CONTROLLER_START_FAILED");
    assert.match(failure.message, /operator download.*--operator-apk/);
    assert.match(startFailure("java.lang.ClassNotFoundException: com.example.Main", "com.example.app").message, /com\.example\.Main/);
  });

  it("ships a bootstrap that matches its maintained source", () => {
    const root = new URL("../../../../../", import.meta.url);
    const digest = (path: string) => createHash("sha256").update(readFileSync(new URL(path, root))).digest("hex");
    const manifest = JSON.parse(readFileSync(new URL("apps/node/session-bootstrap/manifest.json", root), "utf8"));
    assert.equal(manifest.sha256, digest("apps/node/session-bootstrap/classes.dex"));
    assert.equal(manifest.sourceSha256, digest("apps/session-bootstrap/SessionBootstrap.java"));
  });
});

describe("operator controller", () => {
  const configure = (installed: boolean) => {
    const calls: string[] = [];
    const config = getDefaultRuntimeConfig({ deviceId, operatorPackage: "com.androperator.operator" });
    config.runner = {
      ...config.runner,
      run: async (_command, args) => {
        calls.push(args.join(" "));
        const stdout = args.includes("devices") ? `List of devices attached\n${deviceId}\tdevice\n`
          : installed && args.includes("list") ? "package:com.androperator.operator\n" : "";
        return { code: 0, stdout, stderr: "" };
      },
    };
    return { config, calls };
  };

  it("is the default and says when the Operator is missing", async () => {
    assert.deepEqual(await getControllerStatus(configure(true).config), { deviceId, controller: "operator", operatorPackage: "com.androperator.operator" });
    const status = await getControllerStatus(configure(false).config);
    assert.ok(status.controller === "operator");
    assert.equal(status.problem?.code, "OPERATOR_NOT_INSTALLED");
    assert.match(status.problem?.message ?? "", /controller use uiautomator <package>/);
  });

  it("can be chosen when it is already in use", async () => {
    const { config, calls } = configure(true);
    assert.deepEqual(await useOperator(config), { deviceId, controller: "operator", operatorPackage: "com.androperator.operator" });
    assert.ok(!calls.some(call => call.includes("uninstall")));
  });

  it("replaces a uiautomator controller whose app is gone", async () => {
    const gone = await startRunner(() => {});
    await new Promise(resolve => servers.splice(0)[0].close(resolve));
    writeActiveSession({ ...gone, instrumentPid: 2 ** 30 });
    const { config, calls } = configure(true);
    assert.equal((await useOperator(config)).stoppedApp, session.app);
    assert.ok(calls.some(call => call.includes(`uninstall ${session.runnerPackage}`)));
    assert.equal(getController(config), "operator");
  });
});

describe("execution results", () => {
  it("name the controller, and an unsupported action is not dispatched", async () => {
    writeActiveSession(session);
    const config = getDefaultRuntimeConfig({ deviceId });
    const runner = { ...config.runner, run: async () => ({ code: 0, stdout: `List of devices attached\n${deviceId}\tdevice\n`, stderr: "" }) };
    const messages: string[] = [];
    const result = await runExecution(execution({ type: "show_toast", params: { text: "hi" } }), {
      deviceId, runner, logger: { emit: (event: { message: string }) => messages.push(event.message), status: () => ({ status: "disabled" }) } as never,
    });
    assert.ok(!result.ok);
    assert.equal(result.error.code, "CONTROLLER_ACTION_UNSUPPORTED", JSON.stringify(result));
    assert.equal(result.error.controller, "uiautomator");
    assert.ok(!messages.some(message => /^Operator APK .* is installed/.test(message)), messages.join());
    assert.ok(messages.some(message => /uiautomator controller for com\.example\.app/.test(message)), messages.join());
  });
});

describe("controller CLI", () => {
  const cli = fileURLToPath(new URL("../../cli/index.js", import.meta.url));
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, ADB_PATH: "/nonexistent/adb" } });
    return { status: result.status, output: JSON.parse(result.stdout) };
  };
  const use = ["controller", "use", "uiautomator"];
  for (const [label, args] of [
    ["a missing subcommand", ["controller"]],
    ["an unknown subcommand", ["controller", "restart"]],
    ["a missing controller", ["controller", "use"]],
    ["an unknown controller", ["controller", "use", "com.example.app"]],
    ["a missing package", use],
    ["a missing --app value", [...use, "--app"]],
    ["a blank --app", [...use, "--app", ""]],
    ["an invalid package", [...use, "not a package"]],
    ["two different packages", [...use, "com.example.app", "--app", "com.example.other"]],
    ["a package for operator", ["controller", "use", "operator", "com.example.app"]],
    ["uiautomator flags for operator", ["controller", "use", "operator", "--keystore", "x"]],
    ["an extra argument on status", ["controller", "status", "com.example.app"]],
  ] as const) {
    it(`rejects ${label}`, () => {
      const { status, output } = invoke(...args);
      assert.notEqual(status, 0);
      assert.ok(output.code, JSON.stringify(output));
      assert.match(output.message, /--app|controller|--keystore|package/);
    });
  }
  it("teaches the full command when something is missing", () => {
    for (const args of [["controller"], ["controller", "use"], use]) {
      assert.match(invoke(...args).output.message, /androperator controller use uiautomator com\.example\.app --device <id>/);
    }
  });
  for (const [label, args] of [
    ["positional", ["com.example.app"]],
    ["positional after a flag", ["--activity", "com.example.Main", "com.example.app"]],
    ["--app", ["--app", "com.example.app"]],
    ["--package", ["--package", "com.example.app"]],
    ["positional and matching --app", ["com.example.app", "--app", "com.example.app"]],
  ] as const) {
    it(`accepts the package as ${label}`, () => {
      const { status, output } = invoke(...use, ...args, "--device", deviceId);
      assert.equal(status, 1);
      assert.notEqual(output.code, "USAGE", JSON.stringify(output));
    });
  }
  it("reports a recorded controller without adb, in both device flag positions", () => {
    writeActiveSession({ ...session, port: 1 });
    for (const args of [["controller", "status", "--device", deviceId], ["--device", deviceId, "controller", "status"]]) {
      const { status, output } = invoke(...args);
      assert.equal(status, 0, JSON.stringify(output));
      assert.equal(output.controller, "uiautomator");
      assert.equal(output.responding, false);
      assert.equal(output.token, undefined);
    }
  });
  it("points likely guesses to the command", () => {
    for (const guess of ["uiautomator", "uiautomation", "instrument", "attach"]) {
      const { status, output } = invoke(guess);
      assert.notEqual(status, 0);
      assert.equal(output.suggestion, "controller");
      assert.match(output.message, /controller use uiautomator <package>/);
    }
  });
  it("rejects a blank controller directory", () => {
    const result = spawnSync(process.execPath, [cli, "controller", "status", "--device", deviceId], { encoding: "utf8", env: { ...process.env, ANDROPERATOR_CONTROLLER_DIR: "" } });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, "EXECUTION_VALIDATION_FAILED");
  });
  it("documents every subcommand", () => {
    const help = execFileSync(process.execPath, [cli, "controller", "--help"], { encoding: "utf8" });
    for (const text of ["controller status", "use uiautomator <package>", "use operator", "--keystore"]) assert.ok(help.includes(text), text);
  });
});
