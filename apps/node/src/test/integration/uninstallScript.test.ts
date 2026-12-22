import "../support/noRealDevices.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const script = join(repoRoot, "scripts", "androperator_uninstall_all.sh");

describe("androperator_uninstall_all.sh and device leases", () => {
  let root: string;
  let home: string;
  let accountHome: string;
  let bin: string;
  let log: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "androperator-uninstall-script-"));
    home = accountHome = join(root, "home");
    bin = join(root, "bin");
    log = join(root, "calls.log");
    await mkdir(bin, { recursive: true });
    await mkdir(join(home, ".androperator", "logs"), { recursive: true });
    await writeFile(join(home, ".androperator", "config.json"), "{}");
    await writeFile(join(home, ".zshrc"), "export ANDROPERATOR_SKILLS_REGISTRY=x\n");
    await writeFile(log, "");
    // Every tool through which the script reaches this machine is a stub, also pgrep: the
    // script kills the processes that it reports.
    const stubs: Record<string, string> = {
      pgrep: "exit 1",
      perl: 'printf %s "$ACCOUNT_HOME"',
      npm: 'case "$1" in list) echo "@androperator/cli@1.0.0";; esac',
      adb: 'case "$*" in devices) printf "List of devices attached\\nemulator-5554\\tdevice\\n";; *"avd name") printf "OK\\nandroperator-pixel\\n";; *"pm list packages") echo "package:com.androperator.operator";; esac',
      emulator: "echo androperator-pixel",
      avdmanager: "exit 0",
      sleep: "exit 0",
    };
    for (const [name, body] of Object.entries(stubs)) {
      const record = name === "perl" ? "" : `echo "${name} $*" >> "${log}"\n`;
      await writeFile(join(bin, name), `#!/bin/sh\n${record}${body}\n`, { mode: 0o755 });
    }
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const run = (...args: string[]) => {
    const result = spawnSync("/bin/bash", [script, ...args], { encoding: "utf8", env: { HOME: home, ACCOUNT_HOME: accountHome, PATH: `${bin}:/usr/bin:/bin` } });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const changes = async () => (await readFile(log, "utf8")).split("\n").filter((line) => /emu kill|uninstall|delete avd/.test(line));
  const refused = async () => {
    const { code, output } = run();
    assert.strictEqual(code, 1, output);
    assert.strictEqual(await readFile(log, "utf8"), "", "no tool ran");
  };
  const data = (...path: string[]) => join(home, ".androperator", ...path);

  for (const [kind, folder, file] of [["lease", "leases", "Pixel.json"], ["phone lease or hold", "phones", "R5CT0000000.json"]]) {
    for (const args of [[], ["--dry-run"], ["-s", "emulator-5554"]]) {
      it(`changes nothing while a ${kind} is on record (${args.join(" ") || "no options"})`, async () => {
        await mkdir(data("devices", folder), { recursive: true });
        await writeFile(data("devices", folder, file), "{}");

        const { code, output } = run(...args);

        assert.strictEqual(code, 1, output);
        assert.ok(output.includes(data("devices", folder, file)), output);
        assert.match(output, /lease status/);
        assert.strictEqual(await readFile(log, "utf8"), "", "no tool ran");
        assert.ok(existsSync(data("config.json")));
        assert.match(await readFile(join(home, ".zshrc"), "utf8"), /ANDROPERATOR/);
      });
    }
  }

  // 0o444 lists names but reads nothing else, for which `find` reports success on macOS.
  for (const folder of [[], ["devices"], ["devices", "leases"], ["devices", "phones"]]) {
    for (const mode of [0o000, 0o444]) {
      it(`refuses when ${join(".androperator", ...folder)} has mode ${mode.toString(8)}`, async (t) => {
        if (process.getuid?.() === 0) return t.skip("root reads everything");
        for (const records of ["leases", "phones"]) await mkdir(data("devices", records), { recursive: true });
        await writeFile(data("devices", "leases", "Pixel.json"), "{}");
        await chmod(data(...folder), mode);
        try {
          await refused();
        } finally {
          await chmod(data(...folder), 0o700);
        }
      });
    }
  }

  it("refuses for a record behind a symlink, and for a link that leads nowhere", async () => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(join(elsewhere, "leases"), { recursive: true });
    await writeFile(join(elsewhere, "leases", "Pixel.json"), "{}");
    await mkdir(data("devices"));
    await symlink(join(elsewhere, "leases"), data("devices", "leases"));
    await refused();

    await rm(data("devices"), { recursive: true });
    await symlink(elsewhere, data("devices"));
    await refused();

    await rm(elsewhere, { recursive: true });
    await refused();
  });

  it("finds leases under the account's home when HOME points elsewhere", async () => {
    accountHome = join(root, "account");
    await mkdir(join(accountHome, ".androperator", "devices", "leases"), { recursive: true });
    await writeFile(join(accountHome, ".androperator", "devices", "leases", "Pixel.json"), "{}");
    await refused();
  });

  it("keeps the shared device folder and removes the rest when nothing is leased", async () => {
    await mkdir(data("devices", "leases"), { recursive: true });
    await writeFile(data("devices", "fleet.lock"), "");
    await writeFile(data("devices", "maintenance"), "{}");
    await writeFile(data(".hidden"), "");

    const { code, output } = run();

    assert.strictEqual(code, 0, output);
    assert.deepStrictEqual([existsSync(data("devices", "fleet.lock")), existsSync(data("devices", "maintenance"))], [true, true]);
    assert.deepStrictEqual([existsSync(data("config.json")), existsSync(data("logs")), existsSync(data(".hidden"))], [false, false, false]);
    assert.deepStrictEqual(await changes(), [
      "adb -s emulator-5554 emu kill",
      "npm uninstall -g @androperator/cli",
      "adb -s emulator-5554 uninstall com.androperator.operator",
      "avdmanager delete avd --name androperator-pixel",
    ]);
  });

  it("removes the whole data folder when there is no device folder, and nothing in a dry run", async () => {
    assert.strictEqual(run("--dry-run").code, 0);
    assert.ok(existsSync(data("config.json")));
    assert.deepStrictEqual(await changes(), []);

    assert.strictEqual(run().code, 0);
    assert.strictEqual(existsSync(data()), false);
  });
});
