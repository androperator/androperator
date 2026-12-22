#!/usr/bin/env node
// Drives the conformance app through the uiautomator controller with ordinary CLI commands.
// Usage: node validation/uiautomator-controller/run.mjs <device_serial> [operator_apk]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const device = process.argv[2];
if (!device) throw new Error('Usage: run.mjs <device_serial>');
const root = fileURLToPath(new URL('../../', import.meta.url));
const app = 'com.androperator.conformance';
const work = mkdtempSync(join(tmpdir(), 'androperator-controller-check-'));
// A daemon would not see this private controller directory, and may belong to someone else.
const env = { ...process.env, ANDROPERATOR_CONTROLLER_DIR: join(work, 'controllers'), ANDROPERATOR_NO_DAEMON: '1' };
const conformanceApk = join(root, 'apps/android/app-conformance/build/outputs/apk/debug/app-conformance-debug.apk');
const operatorApk = process.argv[3] ?? join(root, 'apps/android/app/build/outputs/apk/debug/app-debug.apk');
const keystore = join(root, '.android/debug.keystore');
const adb = (...args) => execFileSync('adb', ['-s', device, ...args], { encoding: 'utf8', timeout: 60_000 });

function cli(...args) {
  const started = performance.now();
  const result = spawnSync('node', [join(root, 'apps/node/dist/cli/index.js'), ...args, '--device', device],
    { encoding: 'utf8', env, timeout: 60_000 });
  const output = JSON.parse(result.stdout);
  const elapsed = Math.round(performance.now() - started);
  console.log(`${String(elapsed).padStart(6)}ms  rc=${result.status}  ${args.join(' ')}`.slice(0, 140));
  return { ...output, exit: result.status };
}
function ok(...args) {
  const output = cli(...args);
  assert.equal(output.envelope?.status, 'success', JSON.stringify(output).slice(0, 800));
  assert.equal(output.controller, 'uiautomator');
  return output.envelope.stepResults;
}
function fails(code, ...args) {
  const output = cli(...args);
  assert.equal(output.code, code, JSON.stringify(output).slice(0, 800));
  assert.notEqual(output.exit, 0);
}
const read = text => ok('read', '--text-contains', text)[0].data.text;
const hierarchy = () => ok('snapshot')[0].data.text;
const start = (...extra) => cli('controller', 'use', 'uiautomator', app, '--operator-apk', operatorApk, '--keystore', keystore, ...extra);
const bounds = text => hierarchy().match(new RegExp(`text="${text}[^"]*"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`)).slice(1).map(Number);
const firstRow = () => Number(hierarchy().match(/text="row_(\d+)"/)[1]);

try {
  adb('install', '-r', '-t', conformanceApk);
  assert.equal(cli('controller', 'status').controller, 'operator');
  if (adb('shell', 'getprop', 'ro.hardware').trim() === 'droidsim') fails('CONTROLLER_REQUIRED', 'snapshot');
  const started = start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.token, undefined, 'token must stay private');

  ok('wait', '--text', 'Increment');
  assert.equal(read('Counter'), 'Counter: 0');
  ok('click', '--text', 'Increment');
  assert.equal(read('Counter'), 'Counter: 1');
  // A coordinate tap uses the injected gesture path rather than an accessibility action.
  const [left, top, right, bottom] = bounds('Increment');
  ok('click', '--coordinate', String((left + right) >> 1), String((top + bottom) >> 1));
  assert.equal(read('Counter'), 'Counter: 2');
  const [holdLeft, holdTop, holdRight, holdBottom] = bounds('Hold count');
  ok('click', '--long', '--coordinate', String((holdLeft + holdRight) >> 1), String((holdTop + holdBottom) >> 1));
  assert.equal(read('Hold count'), 'Hold count: 1');
  ok('type', 'hello controller', '--role', 'textfield');
  // The keyboard can cover this label, so check the hierarchy rather than a visible match.
  assert.match(hierarchy(), /text="Saved note: hello controller"/);

  ok('click', '--text', 'Open List');
  ok('wait', '--text', 'row_3');
  assert.equal(firstRow(), 0);
  ok('swipe', '--start', '540', '1500', '--end', '540', '700', '--duration-ms', '400');
  const afterSwipe = firstRow();
  assert.ok(afterSwipe > 0, `swipe did not scroll: first row ${afterSwipe}`);
  ok('scroll', 'down');
  const afterScroll = firstRow();
  assert.ok(afterScroll > afterSwipe, `scroll did not advance: ${afterSwipe} -> ${afterScroll}`);
  ok('drag', '--start', '540', '1500', '--end', '540', '900', '--hold-duration-ms', '100', '--move-duration-ms', '400');
  assert.ok(firstRow() > afterScroll, 'drag did not move the list');
  ok('press', 'back');
  ok('wait', '--text', 'Increment');

  // On a full device, leave the app first so that open has to bring it back.
  if (!started.droidSim) ok('press', 'home');
  ok('open', app);
  ok('wait', '--text', 'Increment');

  const screenshot = join(work, 'screen.png');
  const [shot] = ok('screenshot', '--path', screenshot, '--scale', '50');
  assert.equal(shot.data.captureMethod, 'uiautomator');
  assert.ok(statSync(screenshot).size > 5000, 'screenshot looks empty');
  if (process.env.KEEP_SCREENSHOT) execFileSync('cp', [screenshot, process.env.KEEP_SCREENSHOT]);

  if (started.droidSim) fails('CONTROLLER_ACTION_UNSUPPORTED', 'press', 'home');
  fails('CONTROLLER_ACTION_UNSUPPORTED', 'close', app);
  fails('CONTROLLER_ACTION_UNSUPPORTED', 'toast', 'hello');
  assert.equal(cli('controller', 'status').responding, true);

  // A mistake must leave the running controller alone.
  fails('CONTROLLER_RUNNER_BUILD_FAILED', 'controller', 'use', 'uiautomator', app, '--operator-apk', operatorApk, '--keystore', '/nonexistent');
  ok('snapshot');

  const stopped = cli('controller', 'use', 'operator');
  assert.equal(stopped.controller, 'operator');
  assert.equal(stopped.stoppedApp, app);
  assert.ok(!adb('shell', 'pm', 'list', 'packages').includes('com.androperator.session.'), 'runner still installed');

  assert.equal(start().ok, true, 'second start');
  ok('wait', '--text', 'Increment');
  // Ending the app process must surface as a controller failure, never a hang or a silent fallback.
  // DroidSim blocks force-stop while instrumentation runs, so this case needs a full device.
  if (!started.droidSim) {
    adb('shell', 'am', 'force-stop', app);
    fails('CONTROLLER_NOT_RUNNING', 'snapshot');
  }

  // A crash must name the exception, whether the next command or one already running finds it.
  // This also replaces the previous controller, dead or running, without stopping it first.
  assert.equal(start().ok, true, 'start for a crash');
  ok('wait', '--text', 'Increment');
  ok('click', '--text', 'Open List');
  ok('wait', '--text', 'Crash');
  ok('click', '--text', 'Crash');
  const crashed = cli('wait', '--text', 'never shown');
  assert.equal(crashed.code, 'CONTROLLER_NOT_RUNNING');
  assert.match(crashed.message, /IllegalStateException: Conformance crash/);
  assert.ok(crashed.message.includes(`--keystore ${keystore}`), 'recovery command must repeat the options');
  const { crash } = cli('controller', 'status');
  assert.match(crash.stackTrace, /MainActivity\.kt:\d+/);
  assert.match(crash.stackTrace, /Caused by: java\.lang\.RuntimeException: Root cause/);

  const failedStart = start('--activity', 'androperator.conformance.CrashActivity');
  if (failedStart.ok) {
    // The controller can be ready just before the activity crashes.
    fails('CONTROLLER_NOT_RUNNING', 'snapshot');
    assert.match(cli('controller', 'status').crash.reason, /Conformance startup crash/);
    assert.equal(cli('controller', 'use', 'operator').ok, true);
  } else {
    assert.equal(failedStart.code, 'CONTROLLER_START_FAILED');
    assert.match(failedStart.message, /Conformance startup crash/);
    assert.ok(failedStart.details.crash.stackTrace);
  }
  // adb lists every device's forwards regardless of -s.
  const forwards = adb('forward', '--list').split('\n').filter(line => line.startsWith(`${device} `));
  assert.ok(!forwards.some(line => line.includes('androperator-session-')), 'forward still present');
  console.log('PASS');
} catch (error) {
  cli('controller', 'use', 'operator');
  throw error;
} finally {
  rmSync(work, { recursive: true, force: true });
}
