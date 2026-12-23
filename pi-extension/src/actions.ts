import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { NotIdleError, UserError, type Device, type Foreground } from "./adb.ts";
import {
  AmbiguousError, center, collectLabels, formatNode, formatTree, joinPages, matchText, nodesIn, parseTree, resolveRef,
  resolveText, scrollBounds, touchPoint, type Bounds, type Point, type UiNode,
} from "./tree.ts";

export interface Observation {
  foreground: Foreground;
  nodes: UiNode[];
}

interface Seen extends Observation {
  listedRefsOnly?: number[];
}

export interface Result {
  text: string;
  changed: boolean | null;
}

const STATE_DIR = join(homedir(), ".droidpilot");
const SETTLE_MS = 400;
const LONG_PRESS_MS = 1000;
const SWIPE_MS = 300;
const DRAG_MS = 800;
const SCROLL_PERCENT = 40;
const MAX_PAGES = 30;
const SCROLLS_WITHOUT_MOVEMENT_AT_THE_END = 2;
const SCROLL_WITHOUT_FLING_MS = 1000;
const NEW_TASK_AND_RESET_TASK_IF_NEEDED = "0x10200000";
const ENTER = null;
const BETWEEN_PERCENT_AND_S = /(?<=%)(?=s)/;
const LAUNCHER = ["-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER"];

const KEYS = {
  back: "BACK", home: "HOME", enter: "ENTER", "app-switch": "APP_SWITCH", delete: "DEL", tab: "TAB", space: "SPACE",
  escape: "ESCAPE", search: "SEARCH", menu: "MENU", up: "DPAD_UP", down: "DPAD_DOWN", left: "DPAD_LEFT",
  right: "DPAD_RIGHT", "move-home": "MOVE_HOME", "move-end": "MOVE_END", "volume-up": "VOLUME_UP",
  "volume-down": "VOLUME_DOWN", power: "POWER", wakeup: "WAKEUP",
} as const;
export type KeyName = keyof typeof KEYS;
export const KEY_NAMES = Object.keys(KEYS) as KeyName[];

export const DIRECTIONS = ["up", "down", "left", "right"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export function parsePoint(value: string): Point | null {
  const match = /^(\d+)\s*,\s*(\d+)$/.exec(value.trim());
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
}

export function parsePercent(value: string, { width, height }: { width: number; height: number }): Point {
  const match = /^(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%$/.exec(value.trim());
  if (!match || Number(match[1]) > 100 || Number(match[2]) > 100) {
    throw new UserError(`${JSON.stringify(value)} is not a point. Use percent from 0 to 100, for example "50%,90%".`);
  }
  const at = (percent: string, size: number) => Math.min(size - 1, Math.round((Number(percent) / 100) * size));
  return { x: at(match[1]!, width), y: at(match[2]!, height) };
}

const LOOKS_LIKE_PERCENT = /^[\d.]+%\s*,\s*[\d.]+%$/;

export interface ScrollOptions {
  in?: string;
  amount?: number;
  toEnd?: boolean;
  collect?: string;
  maxPages?: number;
}

export interface WaitOptions {
  for?: string;
  gone?: string;
  stable?: boolean;
  timeout?: number;
}

export function splitForInput(text: string): (string | null)[] {
  const bad = [...text].find((char) => char !== "\n" && (char < " " || char > "~"));
  if (bad) {
    throw new UserError(
      `cannot type ${JSON.stringify(bad)}: adb can type only printable ASCII characters and new lines. Nothing was typed.`,
    );
  }
  return text.split("\n").flatMap((line, index) => {
    const pieces: (string | null)[] = line.split(BETWEEN_PERCENT_AND_S).filter(Boolean);
    return index > 0 ? [ENTER, ...pieces] : pieces;
  });
}

export function sameScreen(a: Observation, b: Observation): boolean {
  return JSON.stringify([a.foreground, a.nodes]) === JSON.stringify([b.foreground, b.nodes]);
}

export function describe({ foreground, nodes }: Observation, all = false): string {
  const app = foreground.package ? `${foreground.package}/${foreground.activity}` : "unknown";
  return `foreground: ${app}${foreground.keyboard ? " (keyboard is open)" : ""}\n${formatTree(nodes, all)}`;
}

export class Session {
  private readonly stateFile: string;

  constructor(readonly device: Device) {
    this.stateFile = join(STATE_DIR, `${device.serial.replace(/[^\w.-]/g, "_")}.json`);
  }

  private async read(idleAttempts: number): Promise<Observation> {
    const nodes = parseTree(await this.device.dumpXml(idleAttempts));
    return { foreground: await this.device.foreground(), nodes };
  }

  private async storeAsSeenByAgent(seen: Seen): Promise<void> {
    await mkdir(STATE_DIR, { recursive: true });
    await writeFile(this.stateFile, JSON.stringify(seen));
  }

  private forgetSeenScreen(): Promise<void> {
    return rm(this.stateFile, { force: true });
  }

  private async lastSeen(): Promise<Seen | null> {
    const saved = await readFile(this.stateFile, "utf8").catch(() => null);
    return saved === null ? null : (JSON.parse(saved) as Seen);
  }

  async observe(idleAttempts = 2): Promise<Observation> {
    await this.forgetSeenScreen();
    const screen = await this.read(idleAttempts);
    await this.storeAsSeenByAgent(screen);
    return screen;
  }

  async screenshot(path?: string): Promise<{ file: string; image: Buffer; width: number; height: number }> {
    const image = await this.device.screenshot();
    const file = path ? resolve(path) : join(STATE_DIR, "screenshots", `${this.device.serial}-${Date.now()}.png`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, image);
    return { file, image, width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  }

  private async locate(target: string): Promise<{ screen: Observation; node: UiNode }> {
    const ref = /^@(\d+)$/.exec(target.trim());
    const screen = await this.read(2);
    if (ref) {
      const id = Number(ref[1]);
      const seen = await this.lastSeen();
      if (!seen || (seen.listedRefsOnly && !seen.listedRefsOnly.includes(id))) throw new UserError(`stale ref ${target}, observe again`);
      return { screen, node: resolveRef(id, seen.nodes, screen.nodes) };
    }
    try {
      return { screen, node: resolveText(screen.nodes, target) };
    } catch (error) {
      if (error instanceof AmbiguousError) await this.storeAsSeenByAgent({ ...screen, listedRefsOnly: error.ids });
      throw error;
    }
  }

  private async aim(target: string): Promise<{ before: Observation | null; point: Point; label: string }> {
    const point = LOOKS_LIKE_PERCENT.test(target.trim())
      ? parsePercent(target, await this.device.screenSize())
      : parsePoint(target);
    if (point) return { before: await this.lastSeen(), point, label: "the point" };
    const { screen, node } = await this.locate(target);
    return { before: screen, point: touchPoint(screen.nodes, node), label: formatNode(node) };
  }

  private async observeEffect(done: string, before: Observation | null, note?: (after: Observation) => string): Promise<Result> {
    await sleep(SETTLE_MS);
    let after: Observation;
    try {
      after = await this.observe(1);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { text: `${done}\nchanged: unknown, because ${error.message}`, changed: null };
    }
    const changed = before ? !sameScreen(before, after) : null;
    const word = changed === null ? "changed: unknown (no earlier observation)" : changed ? "changed" : "unchanged";
    return { text: [done, word, note?.(after), describe(after)].filter(Boolean).join("\n"), changed };
  }

  private moveCursorToEnd() {
    return this.sendKey("MOVE_END");
  }

  private touch({ x, y }: Point) {
    return this.device.shell(["input", "tap", `${x}`, `${y}`]);
  }

  private move(from: Point, to: Point, ms: number) {
    return this.device.shell(["input", "swipe", ...[from.x, from.y, to.x, to.y, ms].map(String)], 15_000 + ms);
  }

  private sendKey(code: string) {
    return this.device.shell(["input", "keyevent", `KEYCODE_${code}`]);
  }

  async tap(target: string): Promise<Result> {
    const { before, point, label } = await this.aim(target);
    await this.touch(point);
    return this.observeEffect(`tapped ${label} at ${point.x},${point.y}`, before);
  }

  async longPress(target: string, ms = LONG_PRESS_MS): Promise<Result> {
    const { before, point, label } = await this.aim(target);
    await this.move(point, point, ms);
    return this.observeEffect(`long-pressed ${label} at ${point.x},${point.y}`, before);
  }

  type(text: string, options: { into?: string; submit?: boolean } = {}): Promise<Result> {
    if (!text) throw new UserError("there is no text to type");
    return this.enterText(text, { ...options, replace: false });
  }

  fill(text: string, options: { into?: string; submit?: boolean } = {}): Promise<Result> {
    return this.enterText(text, { ...options, replace: true });
  }

  private async enterText(text: string, options: { into?: string; submit?: boolean; replace: boolean }): Promise<Result> {
    const pieces = splitForInput(text);
    let before = await this.lastSeen();
    if (options.into) {
      const aimed = await this.aim(options.into);
      before = aimed.before;
      await this.touch(aimed.point);
      await sleep(SETTLE_MS);
    }
    try {
      const ready = await this.read(1);
      before ??= ready;
      if (!ready.nodes.some((node) => node.focused && node.editable)) {
        throw new UserError("no text field has focus, so nothing was typed. Give the field to type into.");
      }
    } catch (error) {
      const focusIsUnknown = error instanceof NotIdleError;
      if (!focusIsUnknown) throw error;
    }
    if (options.replace) {
      await this.device.shell(["input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A"]);
      await this.sendKey("DEL");
    } else if (options.into) {
      await this.moveCursorToEnd();
    }
    for (const piece of pieces) {
      if (piece === ENTER) await this.sendKey("ENTER");
      else await this.device.shell(["input", "text", piece], 15_000 + piece.length * 100);
    }
    if (options.submit) await this.sendKey("ENTER");
    const done = `${options.replace ? "filled" : "typed"} ${JSON.stringify(text)}${options.submit ? " and pressed enter" : ""}`;
    return this.observeEffect(done, before, ({ nodes }) => {
      if (options.submit) return "";
      const field = nodes.find((node) => node.focused && node.editable);
      if (!field || field.password || field.text.includes(text)) return "";
      return `note: the focused field now contains ${JSON.stringify(field.text)}, not the exact text that was typed`;
    });
  }

  async press(name: string): Promise<Result> {
    const code = KEYS[name as KeyName];
    if (!code) throw new UserError(`unknown key "${name}". Keys: ${KEY_NAMES.join(", ")}`);
    const before = await this.lastSeen();
    await this.sendKey(code);
    return this.observeEffect(`pressed ${name}`, before);
  }

  swipe(from: string, to: string, ms = SWIPE_MS): Promise<Result> {
    return this.moveBetween("swiped", from, to, ms);
  }

  drag(from: string, to: string, ms = DRAG_MS): Promise<Result> {
    return this.moveBetween("dragged", from, to, ms);
  }

  private async moveBetween(verb: string, from: string, to: string, ms: number): Promise<Result> {
    const start = await this.aim(from);
    const end = await this.aim(to);
    await this.move(start.point, end.point, ms);
    const path = `${start.point.x},${start.point.y} to ${end.point.x},${end.point.y}`;
    return this.observeEffect(`${verb} ${path} in ${ms} ms`, start.before);
  }

  private async scrollPage(direction: Direction, area: Bounds, amount: number): Promise<void> {
    const middle = center(area);
    const vertical = direction === "up" || direction === "down";
    const [start, end] = vertical ? [area.y1, area.y2] : [area.x1, area.x2];
    const near = Math.round(start + (end - start) * (0.5 - amount / 200));
    const far = Math.round(start + (end - start) * (0.5 + amount / 200));
    const at = (value: number): Point => (vertical ? { x: middle.x, y: value } : { x: value, y: middle.y });
    const forward = direction === "down" || direction === "right";
    await this.move(at(forward ? far : near), at(forward ? near : far), SCROLL_WITHOUT_FLING_MS);
  }

  async scroll(direction: Direction, options: ScrollOptions = {}): Promise<Result> {
    const amount = options.amount ?? SCROLL_PERCENT;
    if (amount < 1 || amount > 90) throw new UserError("the scroll amount must be from 1 to 90 percent");
    const found = options.in ? await this.locate(options.in) : { screen: await this.read(2), node: undefined };
    const area = scrollBounds(found.screen.nodes, found.node);
    if (!options.toEnd && !options.collect) {
      await this.scrollPage(direction, area, amount);
      return this.observeEffect(`scrolled ${direction}`, found.screen);
    }

    const contents = (screen: Observation) =>
      JSON.stringify(nodesIn(screen.nodes, area).map(({ text, description, className, bounds }) => [text, description, className, bounds]));
    const labels = (screen: Observation) => (options.collect ? collectLabels(screen.nodes, area, options.collect) : []);
    const limit = options.toEnd ? (options.maxPages ?? MAX_PAGES) : 1;
    const forward = direction === "down" || direction === "right";
    await this.forgetSeenScreen();
    let screen = found.screen;
    let items = labels(screen);
    let complete = true;
    let still = 0;
    let pages = 0;
    while (pages < limit && still < SCROLLS_WITHOUT_MOVEMENT_AT_THE_END) {
      await this.scrollPage(direction, area, amount);
      await sleep(SETTLE_MS);
      const next = await this.read(2);
      if (next.foreground.package !== screen.foreground.package) throw new UserError("another app opened during the scroll, observe again");
      const moved = contents(next) !== contents(screen);
      screen = next;
      still = moved ? 0 : still + 1;
      if (!moved) continue;
      pages++;
      const page = labels(screen);
      const merged = forward ? joinPages(items, page) : joinPages(page, items);
      items = merged.items;
      complete &&= merged.joined;
    }
    await this.storeAsSeenByAgent(screen);
    const end = still === SCROLLS_WITHOUT_MOVEMENT_AT_THE_END ? "reached the end" : options.toEnd ? `stopped after ${limit} pages, before the end` : "";
    const report = [`scrolled ${direction} ${pages} ${pages === 1 ? "page" : "pages"}${end ? `, ${end}` : ""}`, pages ? "changed" : "unchanged"];
    if (options.collect) {
      report.push(`collected ${items.length} items that match ${JSON.stringify(options.collect)}:`, ...items.map((item, index) => `${index + 1}. ${item}`));
      if (!complete) report.push("note: two pages did not overlap, so items can be missing or repeated. Use a smaller amount.");
    }
    return { text: [...report, describe(screen)].join("\n"), changed: pages > 0 };
  }

  async wait(options: WaitOptions): Promise<Result> {
    const timeout = options.timeout ?? 10_000;
    const conditions = [options.for !== undefined, options.gone !== undefined, options.stable === true].filter(Boolean).length;
    if (conditions !== 1) throw new UserError("wait needs exactly one of: for, gone, stable");
    const text = options.for ?? options.gone;
    if (text !== undefined && !text.trim()) throw new UserError("the text to wait for is empty");
    const deadline = Date.now() + timeout;
    let previous: Observation | null = null;
    let problem = "";
    do {
      try {
        const screen = await this.read(1);
        const match = text === undefined ? undefined : matchText(screen.nodes, text)[0];
        const met = options.for !== undefined ? match : options.gone !== undefined ? !match : previous && sameScreen(previous, screen);
        if (met) {
          await this.storeAsSeenByAgent(screen);
          const result = options.for !== undefined ? `found ${formatNode(match!)}`
            : options.gone !== undefined ? `${JSON.stringify(text)} is not on the screen` : "the screen is stable";
          return { text: `${result}\n${describe(screen)}`, changed: null };
        }
        previous = screen;
        problem = "";
      } catch (error) {
        if (!(error instanceof NotIdleError)) throw error;
        previous = null;
        problem = ` Last problem: ${error.message}`;
      }
      await sleep(300);
    } while (Date.now() < deadline);
    const missed = options.for !== undefined ? `${JSON.stringify(text)} did not appear`
      : options.gone !== undefined ? `${JSON.stringify(text)} did not go` : "the screen did not become stable";
    throw new UserError(`${missed} in ${timeout} ms.${problem}`);
  }

  async app(action: string, name?: string): Promise<Result> {
    if (action === "list") return { text: await this.appList(), changed: null };
    if (action === "current") {
      const { package: current, activity } = await this.device.foreground();
      if (!current) throw new UserError("no app has focus");
      return { text: `${current}/${activity}`, changed: null };
    }
    if (action !== "launch" && action !== "stop") throw new UserError("app needs list, current, launch or stop");
    if (!name) throw new UserError(`app ${action} needs a package name`);
    const installed = await this.device.shell(["pm", "list", "packages", name]);
    if (!installed.split("\n").includes(`package:${name}`)) {
      throw new UserError(`${name} is not installed. List the apps to find the package name.`);
    }
    return action === "launch" ? this.launch(name) : this.stop(name);
  }

  private async appList(): Promise<string> {
    const out = await this.device.shell(["cmd", "package", "query-activities", "--brief", ...LAUNCHER]);
    const packages = [...out.matchAll(/^\s*([\w.]+)\/\S+$/gm)].map((match) => match[1]!);
    return [...new Set(packages)].sort().join("\n");
  }

  private async launch(name: string): Promise<Result> {
    const resolved = await this.device.shell(["cmd", "package", "resolve-activity", "--brief", ...LAUNCHER, name]);
    const component = resolved.split("\n").at(-1)!;
    if (!component.startsWith(`${name}/`)) throw new UserError(`${name} has no launcher screen`);
    const before = await this.lastSeen();
    const out = await this.device.shell(["am", "start", "-W", ...LAUNCHER, "-f", NEW_TASK_AND_RESET_TASK_IF_NEEDED, "-n", component], 30_000);
    if (/^Error/m.test(out)) throw new UserError(`could not launch ${name}: ${out}`);
    return this.observeEffect(`launched ${name}`, before);
  }

  private async stop(name: string): Promise<Result> {
    const before = await this.lastSeen();
    await this.device.shell(["am", "force-stop", name]);
    return this.observeEffect(`stopped ${name}`, before);
  }

  async deviceLogs(limit = 100, app?: string): Promise<string> {
    const filter: string[] = [];
    if (app) {
      const pid = await this.device.shell(["pidof", app]).catch(() => "");
      if (!pid) throw new UserError(`${app} is not running, so it has no current logs`);
      filter.push(`--pid=${pid.split(" ")[0]}`);
    }
    return this.device.shell(["logcat", "-d", "-t", String(limit), ...filter]);
  }
}
