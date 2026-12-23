#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPrompt, formatTable, parsePiRun, type PiRun, type TaskResult } from "./score.ts";
import { Adb, adb, type Task, tasks } from "./tasks.ts";

const LAUNCHER = join(import.meta.dir, "../pi.sh");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

let interrupted = false;
let stopAgent: (() => void) | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (!interrupted) console.log("\nStopping. The device settings are being restored.");
    interrupted = true;
    stopAgent?.();
  });
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

async function chooseSerial(requested: string | undefined): Promise<string> {
  const lines = (await adb(["devices"])).split("\n").slice(1).map((line) => line.split("\t"));
  const ready = lines.filter(([, state]) => state === "device").map(([serial]) => serial!);
  if (requested) return ready.includes(requested) ? requested : fail(`device ${requested} is not ready. Ready: ${ready.join(", ") || "none"}`);
  if (ready.length === 0) fail("no Android device is ready. Start an emulator first.");
  if (ready.length > 1) fail(`more than one device is ready. Choose one with --serial: ${ready.join(", ")}`);
  return ready[0]!;
}

async function runAgent(goal: string, serial: string, timeoutMs: number, logPath: string): Promise<PiRun> {
  const child = Bun.spawn(["bash", LAUNCHER, "--mode", "json", "--print", "--no-session", buildPrompt(goal)], {
    env: { ...process.env, DROIDPILOT_SERIAL: serial },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  stopAgent = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  if (interrupted) stopAgent();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopAgent?.();
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  stopAgent = undefined;
  writeFileSync(logPath, stdout);
  const run = parsePiRun(stdout);
  if (interrupted) run.error = "interrupted";
  else if (timedOut) run.error = `timeout after ${timeoutMs / 1000} s`;
  else if (code !== 0) run.error ??= stderr.trim().split("\n").at(-1) || `pi stopped with exit code ${code}`;
  return run;
}

async function reachedGoal(task: Task, device: Adb, answer: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await Bun.sleep(1_000);
    if (await task.check(device, answer)) return true;
  }
  return false;
}

async function runTask(task: Task, device: Adb, timeoutMs: number, outDir: string) {
  const result: TaskResult = { name: task.name, success: false, seconds: 0, toolCalls: null, tokens: null, answer: null, error: null };
  let run: PiRun | undefined;
  try {
    await device.shell("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am force-stop com.android.settings; input keyevent KEYCODE_HOME");
    await task.prepare(device);
    if (await task.check(device, "")) throw new Error("invalid task: the goal is already reached at the start");
    const started = performance.now();
    run = await runAgent(task.goal, device.serial, timeoutMs, join(outDir, `${task.name}.jsonl`));
    result.seconds = Math.round((performance.now() - started) / 1000);
    Object.assign(result, { toolCalls: run.toolCalls, tokens: run.tokens, answer: run.answer, error: run.error });
    result.success = await reachedGoal(task, device, run.answer);
  } catch (error) {
    result.error = messageOf(error);
  }
  try {
    await task.restore(device);
  } catch (error) {
    result.error = [result.error, `RESTORE FAILED: ${messageOf(error)}`].filter(Boolean).join("; ");
  }
  return { result, run };
}

async function gitCommit(): Promise<string | null> {
  const git = async (...args: string[]) => (await Bun.$`git -C ${import.meta.dir} ${args}`.quiet().nothrow().text()).trim();
  const commit = await git("rev-parse", "--short", "HEAD");
  return commit ? commit + ((await git("status", "--porcelain")) ? "-dirty" : "") : null;
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({ options: { serial: { type: "string" }, only: { type: "string" }, timeout: { type: "string", default: "300" } } });
  const timeoutMs = Number(values.timeout) * 1000;
  if (!(timeoutMs > 0)) fail("--timeout must be a number of seconds");
  const selected = tasks.filter((task) => !values.only || task.name === values.only);
  if (selected.length === 0) fail(`no task is named ${values.only}. Tasks: ${tasks.map((task) => task.name).join(", ")}`);

  const device = new Adb(await chooseSerial(values.serial ?? process.env.DROIDPILOT_SERIAL));
  const startedAt = new Date();
  const deviceModel = await device.shell("getprop ro.product.model");
  const androidVersion = await device.shell("getprop ro.build.version.release");
  const outDir = join(import.meta.dir, "results", startedAt.toISOString().slice(0, 19).replaceAll(":", "-"));
  mkdirSync(outDir, { recursive: true });
  console.log(`${selected.length} tasks on ${deviceModel}, Android ${androidVersion} (${device.serial})`);

  const results: TaskResult[] = [];
  let used: PiRun | undefined;
  const stayOn = await device.getSetting("global", "stay_on_while_plugged_in");
  try {
    await device.putSetting("global", "stay_on_while_plugged_in", "7");
    for (const [index, task] of selected.entries()) {
      if (interrupted) break;
      const { result, run } = await runTask(task, device, timeoutMs, outDir);
      if (run?.model) used = run;
      results.push(result);
      const status = `${result.success ? "pass" : "FAIL"}  ${result.seconds} s, ${result.toolCalls ?? 0} tool calls`;
      console.log(`[${index + 1}/${selected.length}] ${task.name}  ${status}${result.error ? `  (${result.error})` : ""}`);
    }
  } finally {
    await device.putSetting("global", "stay_on_while_plugged_in", stayOn);
  }

  const passed = results.filter((result) => result.success).length;
  const summary = {
    startedAt: startedAt.toISOString(),
    interrupted,
    provider: used?.provider ?? process.env.DROIDPILOT_PROVIDER ?? null,
    model: used?.model ?? process.env.DROIDPILOT_MODEL ?? null,
    thinking: used?.thinking ?? process.env.DROIDPILOT_THINKING ?? null,
    commit: await gitCommit(),
    device: { model: deviceModel, android: androidVersion },
    passed,
    total: selected.length,
    tasks: results,
  };
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`\n${formatTable(results)}\n\n${passed} of ${selected.length} passed. Results: ${join(outDir, "summary.json")}`);
  return passed === selected.length;
}

main().then((ok) => process.exit(ok ? 0 : 1), (error) => fail(messageOf(error)));
