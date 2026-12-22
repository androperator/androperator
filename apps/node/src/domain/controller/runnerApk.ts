import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { ERROR_CODES } from "../../contracts/errors.js";

const KEYSTORE_PASSWORD_ENV = "ANDROPERATOR_CONTROLLER_KEYSTORE_PASSWORD";
const BOOTSTRAP_DEX = fileURLToPath(new URL("../../../session-bootstrap/classes.dex", import.meta.url));
export const BOOTSTRAP_CLASS = "androperator.session.SessionBootstrap";

export interface RunnerSigning {
  keystore: string;
  keyAlias?: string;
}

export function getRunnerPackage(app: string): string {
  return `com.androperator.session.${app}`;
}

/** Android fixes an instrumentation's target in its manifest, so every app needs its own runner. */
export function buildRunnerManifest(app: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${getRunnerPackage(app)}">
  <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35"/>
  <application android:label="Androperator session" android:hasCode="true"/>
  <instrumentation android:name="${BOOTSTRAP_CLASS}" android:targetPackage="${app}"/>
</manifest>
`;
}

function newestNumbered(directory: string, prefix = ""): string | undefined {
  if (!existsSync(directory)) return undefined;
  const version = (name: string) => name.slice(prefix.length).split(".").map(Number);
  return readdirSync(directory)
    .filter(name => name.startsWith(prefix) && /^\d+(\.\d+)*$/.test(name.slice(prefix.length)))
    .sort((left, right) => {
      const [a, b] = [version(left), version(right)];
      for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) return difference;
      }
      return 0;
    })
    .map(name => join(directory, name))
    .at(-1);
}

export function findAndroidSdkTools(): { buildTools: string; androidJar: string } {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library", "Android", "sdk"),
    join(homedir(), "Android", "Sdk"),
  ].filter((path): path is string => path !== undefined && path !== "");
  for (const sdk of candidates) {
    const buildTools = newestNumbered(join(sdk, "build-tools"));
    const platform = newestNumbered(join(sdk, "platforms"), "android-");
    if (buildTools !== undefined && platform !== undefined) {
      return { buildTools, androidJar: join(platform, "android.jar") };
    }
  }
  throw {
    code: ERROR_CODES.HOST_DEPENDENCY_MISSING,
    message: "The uiautomator controller needs Android SDK build-tools and a platform. Install both with sdkmanager, or set ANDROID_HOME.",
    details: { searched: candidates },
  };
}

/** Package the bootstrap and Operator APK as an instrumentation of `app`, signed to match it. */
export async function buildRunnerApk(
  config: RuntimeConfig,
  options: { app: string; operatorApk: string; signing: RunnerSigning; workDir: string },
): Promise<string> {
  const { app, operatorApk, signing, workDir } = options;
  const { buildTools, androidJar } = findAndroidSdkTools();
  const run = async (tool: string, args: string[]) => {
    const result = await config.runner.run(join(buildTools, tool), args, { cwd: workDir, timeoutMs: 60_000 });
    if (result.code !== 0) {
      throw {
        code: ERROR_CODES.CONTROLLER_RUNNER_BUILD_FAILED,
        message: `${tool} failed while preparing the uiautomator runner: ${(result.stderr || result.stdout).trim()}`,
        details: { tool, app, keystore: signing.keystore },
      };
    }
  };

  await mkdir(join(workDir, "assets"));
  await Promise.all([
    writeFile(join(workDir, "AndroidManifest.xml"), buildRunnerManifest(app)),
    copyFile(operatorApk, join(workDir, "assets", "operator.apk")),
    copyFile(BOOTSTRAP_DEX, join(workDir, "classes.dex")),
  ]);
  await run("aapt2", ["link", "-o", "linked.apk", "--manifest", "AndroidManifest.xml", "-I", androidJar, "-A", "assets", "-0", "apk"]);
  // aapt stores the entry under the given relative path, which must be exactly classes.dex.
  await run("aapt", ["add", "linked.apk", "classes.dex"]);
  await run("zipalign", ["-f", "4", "linked.apk", "aligned.apk"]);
  // apksigner reads the password itself, so it never appears in this process's arguments.
  const password = process.env[KEYSTORE_PASSWORD_ENV] === undefined ? "pass:android" : `env:${KEYSTORE_PASSWORD_ENV}`;
  await run("apksigner", [
    "sign", "--ks", signing.keystore, "--ks-pass", password, "--key-pass", password,
    ...(signing.keyAlias === undefined ? [] : ["--ks-key-alias", signing.keyAlias]),
    "--out", "runner.apk", "aligned.apk",
  ]);
  return join(workDir, "runner.apk");
}
