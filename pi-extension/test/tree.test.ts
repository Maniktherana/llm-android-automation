import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { UserError } from "../src/adb.ts";
import {
  AmbiguousError, collectLabels, decodeXml, formatTree, joinPages, matchText, parseTree, resolveRef, resolveText, scrollBounds, touchNode,
  touchPoint, type UiNode,
} from "../src/tree.ts";

const xml = (name: string) => readFileSync(new URL(`fixtures/${name}.xml`, import.meta.url), "utf8");
const home = parseTree(xml("settings-home"));
const network = parseTree(xml("network"));
const search = parseTree(xml("search-field"));
const editor = parseTree(xml("contact-editor"));
const screens = { home, network, search, editor };

const byText = (nodes: UiNode[], text: string) => nodes.find((node) => node.text === text)!;
const inside = (inner: UiNode, { x, y }: { x: number; y: number }) =>
  x >= inner.bounds.x1 && x < inner.bounds.x2 && y >= inner.bounds.y1 && y < inner.bounds.y2;

test("every node in the dump is parsed, and each parent comes before its children", () => {
  for (const name of ["settings-home", "network", "search-field", "contact-editor"]) {
    const nodes = parseTree(xml(name));
    expect(nodes.length).toBe(xml(name).match(/<node /g)!.length);
    expect(nodes.every((node, index) => node.id === index + 1 && node.parent < node.id)).toBe(true);
    expect(nodes.filter((node) => node.parent === 0).length).toBe(1);
  }
});

test("a value with double quotes and shell characters is read exactly", () => {
  const field = search.find((node) => node.editable)!;
  expect(field.text).toBe("it's a $HOME & \"q\" 50%s; ls | `x` <b> * ~ \\ end");
  expect(field.focused).toBe(true);
});

test("a dump with a node that cannot be parsed is an error", () => {
  expect(() => parseTree(xml("network").replace('text="VPN"', "text=VPN"))).toThrow(UserError);
});

test("XML escapes are decoded once, also emoji in two halves", () => {
  expect(decodeXml("&amp;lt; &#10;&#x41;")).toBe("&lt; \nA");
  expect(decodeXml("&#55357;&#56832;")).toBe("😀");
});

test("the compact tree keeps all visible labels and controls and drops empty wrappers", () => {
  const compact = formatTree(network).split("\n");
  const full = formatTree(network, true).split("\n");
  expect(full.length).toBe(network.length);
  expect(compact.length).toBeLessThan(full.length);
  for (const node of network) {
    const shown = compact.some((line) => line.trimStart().startsWith(`@${node.id} `));
    if (node.text || node.clickable || node.checkable) expect(shown).toBe(true);
    if (!node.text && !node.description && !node.hint && /Layout$/.test(node.className) && !node.clickable) {
      expect(shown).toBe(node.scrollable || node.focused);
    }
  }
});

test("the tree shows the states that an agent must check", () => {
  const line = (nodes: UiNode[], node: UiNode) =>
    formatTree(nodes).split("\n").find((text) => text.trimStart().startsWith(`@${node.id} `))!;
  const airplane = network.find((node) => node.checkable)!;
  expect(line(network, airplane)).toContain("unchecked");
  expect(line(network, { ...airplane })).not.toContain("disabled");
  expect(line(search, search.find((node) => node.editable)!)).toMatch(/focused.*editable/);
});

test("an exact match wins, then a match without case, then a part of the text", () => {
  const vpn = byText(network, "VPN");
  const nodes = [{ ...vpn, text: "VPN settings" }, { ...vpn, text: "vpn" }, ...network];
  expect(matchText(nodes, "VPN").map((node) => node.text)).toEqual(["VPN"]);
  expect(matchText(nodes, "Vpn").map((node) => node.text)).toEqual(["vpn", "VPN"]);
});

test("case and special dashes are ignored only when there is no exact match", () => {
  expect(matchText(network, "data saver").map((node) => node.text)).toEqual(["Data Saver"]);
  expect(home.some((node) => node.text.includes("Wi\u2011Fi"))).toBe(true);
  expect(matchText(home, "Mobile, Wi-Fi, hotspot").length).toBe(1);
});

test("text that matches different elements refuses to act and gives their refs", () => {
  const off = network.filter((node) => node.text === "Off");
  expect(off.length).toBeGreaterThan(1);
  try {
    resolveText(network, "Off");
    throw new Error("resolveText did not refuse");
  } catch (error) {
    expect(error).toBeInstanceOf(AmbiguousError);
    expect((error as AmbiguousError).ids).toEqual(off.map((node) => node.id));
    for (const node of off) expect((error as Error).message).toContain(`@${node.id} `);
  }
});

test("a label and the row that has the same label are one target", () => {
  const label = byText(network, "VPN");
  const row = touchNode(network, label);
  const nodes = network.map((node) => (node.id === row.id ? { ...node, description: "VPN" } : node));
  expect(touchNode(nodes, resolveText(nodes, "VPN")).id).toBe(row.id);
});

test("text that is not on the screen is an error", () => {
  expect(() => resolveText(network, "Bluetooth keyboard")).toThrow(/no node/);
  expect(() => resolveText(network, "  ")).toThrow(UserError);
});

test("a tap on a label goes to the centre of its clickable row", () => {
  const label = byText(network, "VPN");
  const row = touchNode(network, label);
  expect(label.clickable).toBe(false);
  expect(row.clickable).toBe(true);
  const point = touchPoint(network, label);
  expect(point).toEqual({ x: (row.bounds.x1 + row.bounds.x2) >> 1, y: (row.bounds.y1 + row.bounds.y2) >> 1 });
});

test("a tap never lands on another control inside a big clickable container", () => {
  const nodes = network.map((node) => (node.id === 1 ? { ...node, clickable: true } : node));
  const title = nodes.find((node) => node.text && touchNode(network, node) === node && !node.clickable)
    ?? nodes.find((node) => node.description === "Network & internet")!;
  expect(touchNode(nodes, title).id).toBe(1);
  expect(inside(title, touchPoint(nodes, title))).toBe(true);
  expect(() => touchPoint(network, network[0]!)).toThrow(/container/);
});

test("a ref finds the same node in a new dump of the same screen", () => {
  for (const nodes of Object.values(screens)) {
    const fresh = structuredClone(nodes);
    for (const node of nodes) expect(resolveRef(node.id, nodes, fresh).bounds).toEqual(node.bounds);
  }
});

test("a ref is stale when the node moved, changed its content, or is gone", () => {
  const label = byText(network, "VPN");
  const row = touchNode(network, label);
  const edit = (id: number, change: Partial<UiNode>) =>
    network.map((node) => (node.id === id ? { ...node, ...change } : node));

  const moved = edit(row.id, { bounds: { ...row.bounds, y1: row.bounds.y1 + 10, y2: row.bounds.y2 + 10 } });
  expect(() => resolveRef(row.id, network, moved)).toThrow(/stale ref, observe again/);
  expect(() => resolveRef(row.id, network, edit(label.id, { text: "Hotspot" }))).toThrow(/stale ref/);
  expect(() => resolveRef(row.id, network, home)).toThrow(/stale ref/);
  expect(() => resolveRef(network.length + 1, network, network)).toThrow(/does not exist/);
});

test("a changed state does not make a ref stale", () => {
  const airplane = network.find((node) => node.checkable)!;
  const on = network.map((node) => (node.id === airplane.id ? { ...node, checked: true } : node));
  expect(resolveRef(airplane.id, network, on).checked).toBe(true);
});

test("scroll uses the list around the target, or the largest list", () => {
  const list = network.find((node) => node.scrollable)!;
  expect(scrollBounds(network, byText(network, "VPN"))).toEqual(list.bounds);
  const small = { ...list, id: network.length + 1, bounds: { x1: 0, y1: 0, x2: 10, y2: 10 } };
  expect(scrollBounds([small, ...network])).toEqual(list.bounds);
});

test("pages of a list join without losing or repeating an item", () => {
  const list = ["a", "b", "c", "c", "d", "e", "f", "g", "g", "h"];
  for (const size of [4, 5, 6]) {
    for (const step of [1, 2]) {
      let items = list.slice(0, size);
      for (let top = step; top + size <= list.length; top += step) items = joinPages(items, list.slice(top, top + size)).items;
      expect(items).toEqual(list.slice(0, items.length));
      expect(list.length - items.length).toBeLessThan(step);
    }
  }
});

test("rows that are cut at the edge of a page are replaced by the full rows", () => {
  expect(joinPages(["a | 1", "b | 2", "c"], ["b | 2", "c | 3", "d | 4"])).toEqual({ items: ["a | 1", "b | 2", "c | 3", "d | 4"], joined: true });
  expect(joinPages(["a | 1", "b | 2", "c | 3"], ["2", "c | 3", "d | 4"])).toEqual({ items: ["a | 1", "b | 2", "c | 3", "d | 4"], joined: true });
});

test("pages with nothing in common are reported", () => {
  expect(joinPages(["a", "b"], ["y", "z"])).toEqual({ items: ["a", "b", "y", "z"], joined: false });
});

test("items are collected by role, by resource id and by label", () => {
  const area = scrollBounds(home);
  const titles = collectLabels(home, area, "title");
  expect(titles).toContain("Network & internet");
  expect(collectLabels(home, area, "Network & internet")).toEqual(["Network & internet"]);
  const texts = collectLabels(home, area, "text");
  for (const title of titles) expect(texts).toContain(title);
  expect(collectLabels(home, area, "no such item")).toEqual([]);
});
