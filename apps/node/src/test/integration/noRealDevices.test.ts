import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const testRoot = fileURLToPath(new URL("..", import.meta.url));
const files = readdirSync(testRoot, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".test.js") && !file.endsWith("noRealDevices.test.js"))
  .map((file) => ({ file, source: readFileSync(join(testRoot, file), "utf8") }));

test("every test file that can start a process, or runs the CLI or the HTTP server itself, is isolated", () => {
  const drives = files.filter(({ source }) => /child_process|cli\/index\.js|startServer\(/.test(source));
  assert.ok(drives.length >= 10, `found only ${drives.length}`);
  assert.deepEqual(drives.filter(({ source }) => !/^import "\.\.?\/.*support\/noRealDevices\.js";/m.test(source)).map(({ file }) => file), []);
});

// A file must be safe on its own (`node --test <file>`), not only under `npm test`. These cover each
// way in; cliHelp and gesture run commands that would start a daemon.
const examples = ["integration/mcp.test.js", "integration/serve.test.js", "unit/serve/serve.test.js",
  "unit/cliRegistry.test.js", "unit/cliHelp.test.js", "unit/gesture.test.js"];
describe("a file run on its own reaches no device or SDK tool and leaves no daemon", { concurrency: 3 }, () => {
  for (const file of examples) {
    test(file, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "androperator-real-tools-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const log = join(root, "calls.log");
      writeFileSync(log, "");
      for (const tool of ["adb", "emulator", "sdkmanager", "avdmanager"]) {
        const devices = tool === "adb" ? '[ "$1" = devices ] && printf "List of devices attached\\nPHONE1\\tdevice\\n"\n' : "";
        writeFileSync(join(root, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\n${devices}exit 0\n`);
        chmodSync(join(root, tool), 0o755);
      }
      // What the runner's own isolation set is dropped, so the file has only what it imports. HOME and
      // the SDK variables are dropped so that a failure here cannot reach real tools either.
      const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ANDROID_HOME: _home, ANDROID_SDK_ROOT: _sdk,
        ANDROPERATOR_NO_DAEMON: _daemon, ...env } = process.env;
      const child = spawn(process.execPath, ["--test", join(testRoot, file)], {
        stdio: ["ignore", "pipe", "inherit"], timeout: 110_000,
        env: { ...env, HOME: root, ANDROPERATOR_LOG_DIR: join(root, "logs"), PATH: `${root}:${process.env.PATH}`, ADB_PATH: join(root, "adb") },
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      const status = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(readFileSync(log, "utf8"), "");
      assert.equal(existsSync(join(root, ".androperator/daemon")), false, "it started a daemon");
      assert.equal(status, 0, output);
    });
  }
});
