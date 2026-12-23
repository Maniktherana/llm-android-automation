import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export class UserError extends Error {}

export class NotIdleError extends UserError {}

export interface Foreground {
  package: string | null;
  activity: string | null;
  keyboard: boolean;
}

const MAX_FAILURES_OTHER_THAN_IDLE = 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const IDLE_MESSAGE =
  "the screen keeps changing (animation, timer or video), so the accessibility tree cannot be read. " +
  "Take a screenshot, then act with x,y coordinates.";

function adbPath(): string {
  const home = process.env.ANDROID_HOME;
  const candidates = [
    ...(home ? [join(home, "platform-tools", "adb")] : []),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "adb")),
    join(homedir(), "Library/Android/sdk/platform-tools/adb"),
    join(homedir(), "Android/Sdk/platform-tools/adb"),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new UserError("adb was not found. Install Android platform-tools or set ANDROID_HOME.");
  return found;
}

function run(args: string[], timeoutMs: number): Promise<Buffer> {
  const path = adbPath();
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => {
      reject(new UserError(`adb did not answer in ${timeoutMs / 1000} s: ${args.slice(0, 6).join(" ")}`));
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new UserError(`could not start adb: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      if (code === 0) return resolve(stdout);
      const message = Buffer.concat(err).toString().trim() || stdout.toString().trim() || args.join(" ");
      reject(new UserError(`adb failed (exit ${code}): ${message}`));
    });
  });
}

export function quoteForDevice(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export async function connectedDevices(): Promise<{ serial: string; state: string }[]> {
  const list = () => run(["devices"], 10_000);
  const retryAfterServerRestart = () => sleep(1000).then(list);
  const out = await list().catch(retryAfterServerRestart);
  return out.toString().split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map(([serial = "", state = ""]) => ({ serial, state }));
}

export async function chooseSerial(requested = process.env.DROIDPILOT_SERIAL): Promise<string> {
  const devices = await connectedDevices();
  if (requested) {
    const state = devices.find((device) => device.serial === requested)?.state;
    if (state === "device") return requested;
    throw new UserError(`device ${requested} is ${state ?? "not connected"}. Check the output of \`adb devices\`.`);
  }
  const emulators = devices.filter(({ serial, state }) => state === "device" && serial.startsWith("emulator-"));
  if (emulators.length === 1) return emulators[0]!.serial;
  if (emulators.length === 0) {
    throw new UserError("no Android emulator is running. Start one, or set DROIDPILOT_SERIAL to use a physical device.");
  }
  const serials = emulators.map((device) => device.serial).join(", ");
  throw new UserError(`more than one emulator is running (${serials}). Set DROIDPILOT_SERIAL to one of them.`);
}

export class Device {
  constructor(readonly serial: string) {}

  async shell(args: string[], timeoutMs = 15_000): Promise<string> {
    const out = await run(["-s", this.serial, "shell", ...args.map(quoteForDevice)], timeoutMs);
    return out.toString().replaceAll("\r\n", "\n").trim();
  }

  private async runFixedScript(text: string): Promise<string> {
    return (await run(["-s", this.serial, "shell", text], 15_000)).toString().trim();
  }

  async dumpXml(idleAttempts: number): Promise<string> {
    let last = "";
    for (let idle = 0, other = 0; idle < idleAttempts && other < MAX_FAILURES_OTHER_THAN_IDLE; await sleep(500)) {
      try {
        last = (await run(["-s", this.serial, "exec-out", "uiautomator", "dump", "/dev/tty"], 25_000)).toString();
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      const start = last.indexOf("<?xml");
      const end = last.lastIndexOf("</hierarchy>");
      if (start >= 0 && end > start) return last.slice(start, end + "</hierarchy>".length);
      if (last.includes("could not get idle state")) idle++;
      else other++;
    }
    if (last.includes("could not get idle state")) throw new NotIdleError(IDLE_MESSAGE);
    throw new UserError(`could not read the accessibility tree: ${last.trim().slice(0, 300) || "empty dump"}`);
  }

  async foreground(): Promise<Foreground> {
    const out = await this.runFixedScript(
      "dumpsys window | grep mCurrentFocus=; dumpsys activity activities | grep ResumedActivity; " +
        "dumpsys input_method | grep -o 'mInputShown=[a-z]*'; true",
    );
    const focusedWindow = /mCurrentFocus=Window\{\S+ \S+ ([\w.]+)\/([\w.$]+)\}/.exec(out);
    const resumedActivity = /ResumedActivity[=:] ?ActivityRecord\{\S+ \S+ ([\w.]+)\/([\w.$]+)/.exec(out);
    const match = focusedWindow ?? resumedActivity;
    return {
      package: match?.[1] ?? null,
      activity: match?.[2] ?? null,
      keyboard: out.includes("mInputShown=true"),
    };
  }

  async screenshot(): Promise<Buffer> {
    const out = await run(["-s", this.serial, "exec-out", "screencap", "-p"], 20_000);
    const start = out.indexOf(PNG_SIGNATURE);
    if (start < 0) throw new UserError("the device did not return a PNG image");
    return out.subarray(start);
  }

  async screenSize(): Promise<{ width: number; height: number }> {
    const size = /\bcur=(\d+)x(\d+)/.exec(await this.shell(["dumpsys", "window", "displays"]));
    if (!size) throw new UserError("the screen size could not be read");
    return { width: Number(size[1]), height: Number(size[2]) };
  }

  async info(): Promise<string> {
    const last = (text: string) => text.split("\n").at(-1)!.replace(/^.*: /, "");
    const size = last(await this.shell(["wm", "size"]));
    const density = last(await this.shell(["wm", "density"]));
    const version = await this.shell(["getprop", "ro.build.version.release"]);
    const api = await this.shell(["getprop", "ro.build.version.sdk"]);
    const clock = await this.shell(["date", "+%a %Y-%m-%d %H:%M:%S %Z"]);
    return `serial: ${this.serial}\nscreen: ${size} px\ndensity: ${density} dpi\nandroid: ${version} (API ${api})\ndevice clock: ${clock}`;
  }
}
