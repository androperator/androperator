import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Each file must be safe on its own (`node --test <file>`), not only under `npm test`.
for (const file of ["mcp.test.js", "serve.test.js", "../unit/cliRegistry.test.js"]) {
  test(`${file} never reaches a connected device or the SDK tools`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "androperator-real-tools-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const log = join(root, "calls.log");
    writeFileSync(log, "");
    for (const tool of ["adb", "emulator", "sdkmanager", "avdmanager"]) {
      const devices = tool === "adb" ? '[ "$1" = devices ] && printf "List of devices attached\\nPHONE1\\tdevice\\n"\n' : "";
      writeFileSync(join(root, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\n${devices}exit 0\n`);
      chmodSync(join(root, tool), 0o755);
    }
    // HOME and the SDK variables are dropped so that a failure here cannot reach real tools either.
    const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ANDROID_HOME: _home, ANDROID_SDK_ROOT: _sdk, ...env } = process.env;
    const result = spawnSync(process.execPath, ["--test", fileURLToPath(new URL(file, import.meta.url))], {
      encoding: "utf8", timeout: 110_000,
      env: { ...env, HOME: root, ANDROPERATOR_LOG_DIR: join(root, "logs"), PATH: `${root}:${process.env.PATH}`, ADB_PATH: join(root, "adb") },
    });
    assert.equal(readFileSync(log, "utf8"), "");
    assert.equal(result.status, 0, result.stdout);
  });
}
