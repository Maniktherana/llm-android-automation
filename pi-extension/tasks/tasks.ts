import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { contactIds, parseContactRows, parseDuration, parseNightMode } from "./score.ts";

export interface Task {
  name: string;
  goal: string;
  prepare(device: Adb): Promise<void>;
  check(device: Adb, answer: string): Promise<boolean>;
  restore(device: Adb): Promise<void>;
}

function adbPath(): string {
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library/Android/sdk"), join(homedir(), "Android/Sdk")];
  const paths = sdks.filter((sdk) => !!sdk).map((sdk) => join(sdk!, "platform-tools/adb"));
  const found = paths.find((path) => existsSync(path)) ?? Bun.which("adb");
  if (!found) throw new Error("adb was not found. Install Android platform-tools or set ANDROID_HOME.");
  return found;
}

export async function adb(args: string[], attempts = 4): Promise<string> {
  const child = Bun.spawn([adbPath(), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000, detached: true });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code === 0) return out.replaceAll("\r\n", "\n").trim();
  if (attempts > 1) {
    await Bun.sleep(2_000);
    return adb(args, attempts - 1);
  }
  throw new Error(`adb ${args.slice(0, 6).join(" ")} failed: ${(err || out).trim().slice(0, 300) || "no answer"}`);
}

export class Adb {
  constructor(readonly serial: string) {}

  shell(line: string): Promise<string> {
    return adb(["-s", this.serial, "shell", line]);
  }

  getSetting(table: "system" | "global", key: string): Promise<string> {
    return this.shell(`settings get ${table} ${key}`);
  }

  async putSetting(table: "system" | "global", key: string, value: string): Promise<void> {
    await this.shell(value === "null" ? `settings delete ${table} ${key}` : `settings put ${table} ${key} ${value}`);
  }
}

interface ValueTask {
  name: string;
  goal: string;
  read(device: Adb): Promise<string>;
  write(device: Adb, value: string): Promise<unknown>;
  start: string;
  reached(value: string, answer: string): boolean;
}

function valueTask({ name, goal, read, write, start, reached }: ValueTask): Task {
  let original: string | undefined;
  return {
    name,
    goal,
    async prepare(device) {
      original = await read(device);
      await write(device, start);
    },
    check: async (device, answer) => reached(await read(device), answer),
    async restore(device) {
      if (original === undefined) return;
      await write(device, original);
      original = undefined;
    },
  };
}

const setting = (table: "system" | "global", key: string) => ({
  read: (device: Adb) => device.getSetting(table, key),
  write: (device: Adb, value: string) => device.putSetting(table, key, value),
});

const CONTACT = { name: "Zelda Testperson", number: "555-0142" };
let contactsBefore: Set<string> | undefined;

async function readContacts(device: Adb) {
  const uri = "content://com.android.contacts/data";
  return parseContactRows(await device.shell(`content query --uri ${uri} --projection contact_id:raw_contact_id:mimetype:data1`));
}

async function requireContactsApp(device: Adb): Promise<void> {
  const started = await device.shell("am start -W -a android.intent.action.MAIN -c android.intent.category.APP_CONTACTS");
  const app = /^Activity: ([\w.]+)\//m.exec(started)?.[1];
  if (!app) throw new Error("invalid task: this device has no Contacts app");
  const isAppChooser = app === "android";
  if (isAppChooser) return;
  await Bun.sleep(4_000);
  const running = await device.shell(`pidof ${app}; true`);
  await device.shell(`am force-stop ${app}; input keyevent KEYCODE_HOME`);
  if (!running) throw new Error(`invalid task: the Contacts app (${app}) crashes when it starts on this device`);
}

const createContact: Task = {
  name: "create-contact",
  goal: `Create a contact named ${CONTACT.name} with the phone number ${CONTACT.number}.`,
  async prepare(device) {
    contactsBefore = new Set((await readContacts(device)).map((row) => row.id));
    await requireContactsApp(device);
  },
  async check(device) {
    return contactIds(await readContacts(device), CONTACT, contactsBefore, "both").length > 0;
  },
  async restore(device) {
    if (!contactsBefore) return;
    for (const id of contactIds(await readContacts(device), CONTACT, contactsBefore, "either")) {
      await device.shell(`content delete --uri content://com.android.contacts/raw_contacts/${id}`);
    }
  },
};

const DND_MODES: Record<string, string> = { "0": "off", "1": "priority", "2": "none", "3": "alarms" };

export const tasks: Task[] = [
  valueTask({
    name: "dark-mode",
    goal: "Turn on dark mode.",
    read: async (device) => parseNightMode(await device.shell("cmd uimode night")),
    write: (device, value) => device.shell(`cmd uimode night ${value}`),
    start: "no",
    reached: (value) => value === "yes",
  }),
  valueTask({
    name: "airplane-mode",
    goal: "Turn on airplane mode.",
    read: (device) => device.getSetting("global", "airplane_mode_on"),
    write: (device, value) => device.shell(`cmd connectivity airplane-mode ${value === "1" ? "enable" : "disable"}`),
    start: "0",
    reached: (value) => value === "1",
  }),
  valueTask({
    name: "do-not-disturb",
    goal: "Turn on Do Not Disturb.",
    read: (device) => device.getSetting("global", "zen_mode"),
    write: (device, value) => device.shell(`cmd notification set_dnd ${DND_MODES[value] ?? "off"}`),
    start: "0",
    reached: (value) => ["1", "2", "3"].includes(value),
  }),
  valueTask({
    name: "screen-timeout",
    goal: "Set the screen to turn off after 5 minutes of inactivity.",
    ...setting("system", "screen_off_timeout"),
    start: "60000",
    reached: (value) => value === "300000",
  }),
  valueTask({
    name: "larger-text",
    goal: "Make the system font size larger than the default size.",
    ...setting("system", "font_scale"),
    start: "1.0",
    reached: (value) => Number(value) > 1,
  }),
  valueTask({
    name: "auto-rotate",
    goal: "Turn on auto-rotate for the screen.",
    ...setting("system", "accelerometer_rotation"),
    start: "0",
    reached: (value) => value === "1",
  }),
  createContact,
  valueTask({
    name: "read-timeout",
    goal: "After how much inactivity does the screen turn off? Do not change the setting. Answer with a number and a unit.",
    ...setting("system", "screen_off_timeout"),
    start: "600000",
    reached: (value, answer) => value === "600000" && parseDuration(answer) === Number(value),
  }),
];
