import "../support/noRealDevices.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { emulatorBackend } from "../../adapters/android-emulator/index.js";
import { toLeaseStates } from "../../adapters/android-emulator/packageBackend.js";
import type { ConfiguredAvdDetails, CreateAvdOptions } from "../../adapters/android-emulator/contracts.js";
import { getDefaultRuntimeConfig, type RuntimeConfig } from "../../adapters/android-bridge/runtimeConfig.js";
import { createAvd, ensureSystemImageInstalled } from "../../domain/android-emulators/lifecycle.js";
import { listConfiguredAvds } from "../../domain/android-emulators/configuredAvds.js";
import { listRunningEmulators } from "../../domain/android-emulators/runningEmulators.js";
import { cmdEmulatorStart } from "../../cli/commands/emulator.js";
import { mapServeErrorCodeToStatus, startServer } from "../../cli/commands/serve.js";
import { fakeEmulators } from "./fakes/fakeEmulators.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";

const avd: ConfiguredAvdDetails = {
  name: "test-avd", exists: true, running: false, apiLevel: 35, abi: "arm64-v8a",
  playStore: true, deviceProfile: "pixel_7", systemImage: "system-images;android-35;google_apis_playstore;arm64-v8a",
};
const launchError = { code: "EMULATOR_START_FAILED", message: "backend launch rejected" };

test("consumer supplies defaults and explicit replacement/license policy without dropping blank overrides", async (t) => {
  const config = getDefaultRuntimeConfig({ runner: new FakeProcessRunner() });
  const calls: CreateAvdOptions[] = [];
  t.mock.method(emulatorBackend, "createAvd", async (received: RuntimeConfig, options: CreateAvdOptions) => {
    assert.equal(received, config);
    calls.push(options);
  });
  await createAvd(config, { name: "test-avd" });
  assert.deepEqual(calls[0], {
    name: "test-avd", systemImage: avd.systemImage, deviceProfile: "pixel_7",
    dataPartitionSize: "12G", replace: true, acceptLicenses: true,
  });
  await createAvd(config, { name: "test-avd", systemImage: "", deviceProfile: "custom", dataPartitionSize: "4G" });
  assert.deepEqual(calls[1], { ...calls[0], systemImage: "", deviceProfile: "custom", dataPartitionSize: "4G" });
  const install = t.mock.method(emulatorBackend, "ensureSystemImageInstalled", async () => {});
  await ensureSystemImageInstalled(config);
  assert.deepEqual(install.mock.calls[0].arguments, [config, avd.systemImage, { acceptLicenses: true }]);
});

test("consumer adds compatibility to raw configured and running backend facts", async (t) => {
  const config = getDefaultRuntimeConfig({ runner: new FakeProcessRunner() });
  const unsupported = { ...avd, apiLevel: 36 };
  t.mock.method(emulatorBackend, "listConfiguredAvds", async () => [unsupported]);
  t.mock.method(emulatorBackend, "inspectConfiguredAvd", async () => unsupported);
  t.mock.method(emulatorBackend, "listRunningEmulators", async () => [
    { type: "emulator", avdName: avd.name, serial: "emulator-5554", booted: true },
  ]);
  const configured = await listConfiguredAvds(config);
  assert.equal(configured[0].supported, false);
  assert.deepEqual(configured[0].unsupportedReasons, ["unsupported_api_level"]);
  assert.deepEqual(await listRunningEmulators(config), [{
    type: "emulator", avdName: avd.name, serial: "emulator-5554", booted: true,
    supported: false, unsupportedReasons: ["unsupported_api_level"],
  }]);
});

type Reply = { status: number; body: Record<string, unknown> };

async function withServer(run: (request: (path: string, body?: unknown) => Promise<Reply>) => Promise<void>): Promise<void> {
  const server: Server = await startServer({ host: "127.0.0.1", port: 0, verbose: false });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await run(async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: path === "/ping" ? "GET" : "POST", signal: AbortSignal.timeout(5_000),
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("CLI and HTTP preserve a launch failure, change no settings, and HTTP keeps serving", async (t) => {
  const { calls } = fakeEmulators(t, { "test-avd": { startError: launchError } });
  assert.deepEqual(JSON.parse(await cmdEmulatorStart(avd.name, { format: "json" })), launchError);
  await withServer(async (request) => {
    assert.deepEqual(await request("/android/emulators/test-avd/start"), { status: 500, body: { ok: false, error: launchError } });
    assert.equal((await request("/ping")).status, 200);
  });
  assert.deepEqual(calls, ["start test-avd", "start test-avd"]);
});

test("CLI and HTTP refuse a leased emulator with its details and advice, and accept its lease", async (t) => {
  const { calls } = fakeEmulators(t, { "test-avd": { lease: "0123abcd" } });
  const refused = JSON.parse(await cmdEmulatorStart(avd.name, { format: "json" }));
  assert.equal(refused.code, "LEASE_HELD");
  assert.deepEqual(refused.details, { avd: "test-avd", holder: { purpose: "tests" } });
  assert.match(refused.hint, /lease status/);
  await withServer(async (request) => {
    const path = "/android/emulators/test-avd";
    assert.deepEqual(await request(`${path}/start`), { status: 409, body: { ok: false, error: refused } });
    assert.deepEqual(await request(`${path}/start`, { lease: "0123abcd" }),
      { status: 200, body: { ok: true, type: "emulator", avdName: "test-avd", serial: "emulator-5560", booted: true } });
    assert.equal((await request(`${path}/stop`)).status, 409);
    assert.deepEqual(await request(`${path}/stop`, { lease: "0123abcd" }),
      { status: 200, body: { ok: true, avdName: "test-avd", stopped: true } });
    calls.length = 0;
    for (const lease of ["", 5, null]) {
      for (const action of ["start", "stop"]) {
        assert.deepEqual(await request(`${path}/${action}`, { lease }),
          { status: 400, body: { ok: false, error: { code: "INVALID_BODY", message: "lease must be a lease ID string" } } });
      }
    }
    assert.deepEqual(calls, []);
  });
});

test("HTTP status tells a caller's mistake, a device in use and an unavailable lease system apart", () => {
  for (const [status, codes] of Object.entries({
    400: ["INVALID_ARGUMENT", "LEASE_UNSUPPORTED_PLATFORM"],
    404: ["LEASE_NOT_FOUND", "EMULATOR_NOT_FOUND"],
    409: ["LEASE_HELD", "LEASE_RESERVED", "LEASE_EXPIRED", "LEASE_WRONG_DEVICE", "LEASE_PORT_BUSY", "LEASE_NOT_GONE", "EMULATOR_ALREADY_RUNNING"],
    503: ["LEASE_MAINTENANCE", "LEASE_LOCK_TIMEOUT", "LEASE_HELPER_UNAVAILABLE", "LEASE_STORE_ERROR"],
  })) for (const code of codes) assert.equal(mapServeErrorCodeToStatus(code), Number(status), code);
});

test("a lease state says what runs, where, and which lease holds it", () => {
  const holder = (kind: string) => ({ kind, lease: `${kind}-id`, heldAs: "Deleted" });
  const avd = (name: string, state: string, serial: string | null, kind?: string) => ({ name, aliases: [`${name}-alias`], state, serial, holder: kind ? holder(kind) : null });
  const states = toLeaseStates({
    avds: [avd("Free", "free", null), avd("Old", "free", null, "idle"), avd("Mine", "unleased-running", "emulator-5554"), avd("Released", "idle", "emulator-5556", "idle"),
      avd("Leased", "leased", "emulator-5558", "lease"), avd("Expired", "stale", "emulator-5560", "lease"), avd("Booting", "reserved", "emulator-5562", "ordinary")],
    orphans: [{ holder: holder("lease") }, { holder: null }],
  });
  assert.deepEqual(states.map(({ names, serial, runsUnleased, lease }) => [names.join(), serial, runsUnleased, lease]), [
    ["Free,Free-alias", null, false, undefined], ["Old,Old-alias", null, false, undefined],
    ["Mine,Mine-alias", "emulator-5554", true, undefined], ["Released,Released-alias", "emulator-5556", true, undefined],
    ["Leased,Leased-alias", "emulator-5558", false, "lease-id"], ["Expired,Expired-alias", "emulator-5560", false, "lease-id"],
    ["Booting,Booting-alias", "emulator-5562", false, undefined], ["Deleted", null, false, "lease-id"],
  ]);
});
