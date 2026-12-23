import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parsePercent, parsePoint, sameScreen, splitForInput, type Observation } from "../src/actions.ts";
import { UserError, quoteForDevice } from "../src/adb.ts";
import { parseTree } from "../src/tree.ts";

const screen = (): Observation => ({
  foreground: { package: "com.android.settings", activity: "com.android.settings.SubSettings", keyboard: false },
  nodes: parseTree(readFileSync(new URL("fixtures/network.xml", import.meta.url), "utf8")),
});

test("a quoted argument reaches the program unchanged through a real shell", () => {
  for (const text of ["a b", "it's", '"q" & $HOME; ls | `id` > x', "* ~ \\ end", "", "-5", "new\nline"]) {
    const result = Bun.spawnSync(["sh", "-c", `printf %s ${quoteForDevice(text)}`]);
    expect(result.stdout.toString()).toBe(text);
  }
});

test("text is split so that `input text` never receives %s", () => {
  for (const text of ["50%s off", "%s%s", "100%", "a%%sb", "plain"]) {
    const pieces = splitForInput(text);
    expect(pieces.join("")).toBe(text);
    expect(pieces.some((piece) => piece?.includes("%s"))).toBe(false);
  }
});

test("a new line becomes one press of Enter", () => {
  expect(splitForInput("a\n\nb")).toEqual(["a", null, null, "b"]);
});

test("text that adb cannot type is refused before anything is typed", () => {
  for (const text of ["naïve", "नमस्ते", "ok 😀", "tab\there"]) expect(() => splitForInput(text)).toThrow(UserError);
});

test("a point is two whole numbers and nothing else", () => {
  expect(parsePoint(" 540, 1200 ")).toEqual({ x: 540, y: 1200 });
  for (const text of ["540", "a,b", "1,2,3", "-1,5", "1.5,2"]) expect(parsePoint(text)).toBeNull();
});

test("a percent point stays on the screen, and other text is refused", () => {
  const size = { width: 1080, height: 2400 };
  expect(parsePercent("50%, 25%", size)).toEqual({ x: 540, y: 600 });
  expect(parsePercent("100%,100%", size)).toEqual({ x: 1079, y: 2399 });
  for (const text of ["101%,5%", "50,50", "50%", "1.2.3%,4%"]) expect(() => parsePercent(text, size)).toThrow(UserError);
});

test("a screen is changed when a state, a text or the app is different", () => {
  expect(sameScreen(screen(), screen())).toBe(true);
  const toggled = screen();
  toggled.nodes.find((node) => node.checkable)!.checked = true;
  expect(sameScreen(screen(), toggled)).toBe(false);
  const other = screen();
  other.foreground.activity = "Other";
  expect(sameScreen(screen(), other)).toBe(false);
});
