#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { DIRECTIONS, KEY_NAMES, Session, describe, type Direction, type Result } from "./actions.ts";
import { Device, UserError, chooseSerial, connectedDevices } from "./adb.ts";
import { startTrace } from "./trace.ts";

const HELP = `droidpilot - observe and operate one Android device

Usage: droidpilot [-d <serial>] <command>

See
  devices                                     list connected devices
  observe [--all] [--json]                    foreground app and accessibility tree
  screenshot [path]                           save a PNG and print its path
  wait --for "<text>" [--timeout ms]          wait until the text is on the screen (default 10000)
  wait --gone "<text>" | wait --stable        wait until the text goes, or until the screen is stable
  device-logs [--app package] [--limit n]     recent logcat lines (default 100)
  device-info                                 screen size, density, Android version, clock

Act (each one prints "changed" or "unchanged" and the new tree)
  tap <target>
  long-press <target> [--duration ms]
  type "<text>" [--into <target>] [--submit]  add text to a field
  fill "<text>" [--into <target>] [--submit]  replace the text of a field
  press <name>                                ${KEY_NAMES.slice(0, 7).join(", ")}, ...
  swipe <from> <to> [--duration ms]
  drag <from> <to> [--duration ms]            slow, for a slider or a reorder
  scroll <up|down|left|right> [--in <target>] [--amount percent]
         [--to-end] [--collect <role|id|label>] [--max-pages n]

Apps
  app list | app current | app launch <package> | app stop <package>

A target is @ref from the latest observation, "visible text", x,y in pixels, or 50%,90% of the screen.
Put -- before text that starts with a dash.
The device is -d, then DROIDPILOT_SERIAL, then the only running emulator.`;

const OPTIONS = {
  device: { type: "string", short: "d" },
  help: { type: "boolean", short: "h" },
  all: { type: "boolean" },
  json: { type: "boolean" },
  into: { type: "string" },
  submit: { type: "boolean" },
  for: { type: "string" },
  gone: { type: "string" },
  stable: { type: "boolean" },
  in: { type: "string" },
  amount: { type: "string" },
  "to-end": { type: "boolean" },
  collect: { type: "string" },
  "max-pages": { type: "string" },
  duration: { type: "string" },
  timeout: { type: "string" },
  app: { type: "string" },
  limit: { type: "string" },
} as const;

const COMMANDS: Record<string, { args: [min: number, max: number]; options?: string[] }> = {
  devices: { args: [0, 0] },
  observe: { args: [0, 0], options: ["all", "json"] },
  screenshot: { args: [0, 1] },
  wait: { args: [0, 0], options: ["for", "gone", "stable", "timeout"] },
  "device-logs": { args: [0, 0], options: ["app", "limit"] },
  "device-info": { args: [0, 0] },
  tap: { args: [1, 1] },
  "long-press": { args: [1, 1], options: ["duration"] },
  type: { args: [1, 1], options: ["into", "submit"] },
  fill: { args: [1, 1], options: ["into", "submit"] },
  press: { args: [1, 1] },
  swipe: { args: [2, 2], options: ["duration"] },
  drag: { args: [2, 2], options: ["duration"] },
  scroll: { args: [1, 1], options: ["in", "amount", "to-end", "collect", "max-pages"] },
  app: { args: [1, 2] },
};

function positive(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new UserError(`${name} must be a positive whole number`);
  return number;
}

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new UserError(error instanceof Error ? error.message : String(error));
  }
}

const argv = process.argv.slice(2);
const trace = startTrace("cli", argv);

async function execute(): Promise<Result> {
  const { values, positionals } = parse(argv);
  const [command, ...args] = positionals;
  const say = (text: string): Result => ({ text, changed: null });
  if (values.help || !command) return say(HELP);

  const spec = COMMANDS[command];
  if (!spec) throw new UserError(`unknown command "${command}". Run \`droidpilot --help\`.`);
  const extra = Object.keys(values).find((name) => name !== "device" && !spec.options?.includes(name));
  if (extra) throw new UserError(`${command} does not accept --${extra}`);
  if (args.length < spec.args[0] || args.length > spec.args[1]) {
    throw new UserError(`wrong number of arguments for ${command}. Put quotes around text with spaces. See --help.`);
  }
  const [first = "", second] = args;

  if (command === "devices") {
    const devices = await connectedDevices();
    return say(devices.map((device) => `${device.serial}\t${device.state}`).join("\n") || "no devices");
  }

  const requested = values.device ?? process.env.DROIDPILOT_SERIAL;
  trace.serial = requested || null;
  trace.serial = await chooseSerial(requested);
  const session = new Session(new Device(trace.serial));

  switch (command) {
    case "observe": {
      const screen = await session.observe();
      return say(values.json ? JSON.stringify(screen) : describe(screen, values.all));
    }
    case "screenshot": {
      const { file, width, height } = await session.screenshot(first || undefined);
      return say(`${file}\n${width}x${height} px`);
    }
    case "wait":
      return session.wait({ for: values.for, gone: values.gone, stable: values.stable, timeout: positive(values.timeout, "--timeout") });
    case "device-logs": return say(await session.deviceLogs(positive(values.limit, "--limit"), values.app));
    case "device-info": return say(await session.device.info());
    case "tap": return session.tap(first);
    case "long-press": return session.longPress(first, positive(values.duration, "--duration"));
    case "type": return session.type(first, { into: values.into, submit: values.submit });
    case "fill": return session.fill(first, { into: values.into, submit: values.submit });
    case "press": return session.press(first);
    case "swipe": return session.swipe(first, second!, positive(values.duration, "--duration"));
    case "drag": return session.drag(first, second!, positive(values.duration, "--duration"));
    case "scroll": {
      if (!DIRECTIONS.includes(first as Direction)) throw new UserError("scroll needs up, down, left or right");
      return session.scroll(first as Direction, {
        in: values.in, amount: positive(values.amount, "--amount"), toEnd: values["to-end"],
        collect: values.collect, maxPages: positive(values["max-pages"], "--max-pages"),
      });
    }
    default: return session.app(first, second);
  }
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    trace.finish(code, null, `stopped by ${signal}`);
    process.exit(code);
  });
}

try {
  const result = await execute();
  trace.finish(0, result.changed);
  console.log(result.text);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  trace.finish(1, null, message);
  console.error(`error: ${message}`);
  if (!(error instanceof UserError) && error instanceof Error) console.error(error.stack);
  process.exitCode = 1;
}
