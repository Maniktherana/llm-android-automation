import { UserError } from "./adb.ts";

export class AmbiguousError extends UserError {
  constructor(message: string, readonly ids: number[]) {
    super(message);
  }
}

export interface Bounds { x1: number; y1: number; x2: number; y2: number }
export interface Point { x: number; y: number }

export interface UiNode {
  id: number;
  parent: number;
  depth: number;
  className: string;
  package: string;
  resourceId: string;
  text: string;
  description: string;
  hint: string;
  bounds: Bounds;
  clickable: boolean;
  longClickable: boolean;
  checkable: boolean;
  checked: boolean;
  selected: boolean;
  focused: boolean;
  enabled: boolean;
  scrollable: boolean;
  password: boolean;
  editable: boolean;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(value: string): string {
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) => {
    if (name) return NAMED_ENTITIES[name] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const NODE_TAG_WITH_EITHER_QUOTE = /<node\b((?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<\/node>/g;
const ATTRIBUTE_WITH_EITHER_QUOTE = /([\w:-]+)=("[^"]*"|'[^']*')/g;

export function parseTree(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  const open: UiNode[] = [];
  for (const tag of xml.matchAll(NODE_TAG_WITH_EITHER_QUOTE)) {
    if (tag[0] === "</node>") {
      open.pop();
      continue;
    }
    const attributes = new Map<string, string>();
    for (const [, key, value] of tag[1]!.matchAll(ATTRIBUTE_WITH_EITHER_QUOTE)) {
      attributes.set(key!, decodeXml(value!.slice(1, -1)));
    }
    const get = (key: string) => attributes.get(key) ?? "";
    const is = (key: string) => get(key) === "true";
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = (get("bounds").match(/-?\d+/g) ?? []).map(Number);
    const className = get("class");
    const node: UiNode = {
      id: nodes.length + 1,
      parent: open.at(-1)?.id ?? 0,
      depth: open.length,
      className,
      package: get("package"),
      resourceId: get("resource-id"),
      text: get("text"),
      description: get("content-desc"),
      hint: get("hint"),
      bounds: { x1, y1, x2, y2 },
      clickable: is("clickable"),
      longClickable: is("long-clickable"),
      checkable: is("checkable"),
      checked: is("checked"),
      selected: is("selected"),
      focused: is("focused"),
      enabled: is("enabled"),
      scrollable: is("scrollable"),
      password: is("password"),
      editable: /EditText|AutoComplete/.test(className),
    };
    nodes.push(node);
    if (!tag[2]) open.push(node);
  }
  const nodesInXml = xml.split("<node").length - 1;
  if (nodes.length !== nodesInXml) throw new UserError("the accessibility tree could not be parsed");
  return nodes;
}

export const center = ({ x1, y1, x2, y2 }: Bounds): Point => ({
  x: Math.floor((x1 + x2) / 2),
  y: Math.floor((y1 + y2) / 2),
});

const isVisible = ({ bounds }: UiNode) => bounds.x2 > bounds.x1 && bounds.y2 > bounds.y1;
const contains = (b: Bounds, p: Point) => p.x >= b.x1 && p.x < b.x2 && p.y >= b.y1 && p.y < b.y2;
const parentOf = (nodes: UiNode[], node: UiNode): UiNode | undefined => nodes[node.parent - 1];

function isInside(nodes: UiNode[], node: UiNode, ancestor: UiNode): boolean {
  for (let at = parentOf(nodes, node); at; at = parentOf(nodes, at)) if (at.id === ancestor.id) return true;
  return false;
}

function isUseful(node: UiNode): boolean {
  const hasLabel = Boolean(node.text || node.description || node.hint);
  const hasAction = node.clickable || node.longClickable || node.checkable || node.scrollable || node.editable;
  return isVisible(node) && (hasLabel || hasAction || node.focused);
}

function role(node: UiNode): string {
  if (node.editable) return "field";
  const name = node.className.split(".").at(-1) ?? "";
  if (/Switch|Toggle/.test(name)) return "switch";
  if (/CheckBox/.test(name)) return "checkbox";
  if (/RadioButton/.test(name)) return "radio";
  if (/Button/.test(name)) return "button";
  if (node.scrollable) return "list";
  if (/Image/.test(name)) return "image";
  if (/TextView/.test(name)) return "text";
  return name === "View" || /Layout|ViewGroup/.test(name) ? "group" : name.toLowerCase();
}

function states(node: UiNode): string[] {
  return [
    node.clickable && "clickable",
    node.checkable && (node.checked ? "checked" : "unchecked"),
    node.selected && "selected",
    node.focused && "focused",
    !node.enabled && "disabled",
    node.scrollable && "scrollable",
    node.editable && "editable",
    node.password && "password",
  ].filter((state) => state !== false);
}

export function formatNode(node: UiNode): string {
  const parts = [`@${node.id}`, role(node)];
  if (node.text) parts.push(JSON.stringify(node.text));
  if (node.description && node.description !== node.text) parts.push(`desc=${JSON.stringify(node.description)}`);
  if (node.hint && node.hint !== node.text) parts.push(`hint=${JSON.stringify(node.hint)}`);
  if (node.resourceId) parts.push(`#${node.resourceId.split("/").at(-1)}`);
  const flags = states(node);
  if (flags.length) parts.push(`[${flags.join(", ")}]`);
  return parts.join(" ");
}

export function formatTree(nodes: UiNode[], all = false): string {
  const shownDepth = new Map<number, number>([[0, 0]]);
  const lines: string[] = [];
  for (const node of nodes) {
    const depth = shownDepth.get(node.parent) ?? 0;
    const shown = all || isUseful(node);
    shownDepth.set(node.id, shown ? depth + 1 : depth);
    if (shown) lines.push("  ".repeat(depth) + formatNode(node));
  }
  return lines.join("\n") || "(no useful nodes; take a screenshot)";
}

function identity(nodes: UiNode[], node: UiNode): string {
  const innerLabels = node.scrollable
    ? []
    : nodes.filter((child) => isInside(nodes, child, node)).map((child) => [child.text, child.description]);
  const { x1, y1, x2, y2 } = node.bounds;
  return JSON.stringify([
    node.package, node.className, node.resourceId, node.text, node.description, x1, y1, x2, y2, innerLabels,
  ]);
}

export function resolveRef(id: number, seen: UiNode[], current: UiNode[]): UiNode {
  const old = seen[id - 1];
  if (!old) throw new UserError(`@${id} does not exist in the latest observation, observe again`);
  const wanted = identity(seen, old);
  const matches = current.filter((node) => identity(current, node) === wanted);
  const match = matches.find((node) => node.id === id) ?? matches[0];
  if (!match) throw new UserError(`stale ref, observe again (@${id} was: ${formatNode(old)})`);
  return match;
}

const lowerCaseWithAsciiPunctuation = (value: string) =>
  value.toLowerCase().replace(/[\u2010-\u2015]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u00a0\u2009\u202f]/g, " ");

export function matchText(nodes: UiNode[], query: string): UiNode[] {
  const wanted = lowerCaseWithAsciiPunctuation(query);
  const labels = (node: UiNode) => [node.text, node.description, node.hint].filter(Boolean);
  const levels: ((label: string) => boolean)[] = [
    (label) => label === query,
    (label) => lowerCaseWithAsciiPunctuation(label) === wanted,
    (label) => lowerCaseWithAsciiPunctuation(label).includes(wanted),
  ];
  for (const level of levels) {
    const found = nodes.filter((node) => isVisible(node) && labels(node).some(level));
    if (found.length) return found;
  }
  return [];
}

const accepts = (node: UiNode) => node.clickable || node.longClickable || node.editable || node.checkable;

export function touchNode(nodes: UiNode[], node: UiNode): UiNode {
  for (let at: UiNode | undefined = node; at; at = parentOf(nodes, at)) if (accepts(at)) return at;
  return node;
}

export function resolveText(nodes: UiNode[], query: string): UiNode {
  if (!query.trim()) throw new UserError("the target text is empty");
  const matches = matchText(nodes, query);
  if (!matches.length) {
    throw new UserError(`no node on this screen matches ${JSON.stringify(query)}. Observe, scroll, or use a screenshot.`);
  }
  const touchTargets = new Set(matches.map((node) => touchNode(nodes, node).id));
  if (touchTargets.size > 1) {
    const list = matches.map((node) => `  ${formatNode(node)}`).join("\n");
    throw new AmbiguousError(
      `${matches.length} nodes match ${JSON.stringify(query)}. Nothing was done. Choose one ref:\n${list}`,
      matches.map((node) => node.id),
    );
  }
  return matches[0]!;
}

const overlaps = (a: Bounds, b: Bounds) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

export function nodesIn(nodes: UiNode[], area: Bounds): UiNode[] {
  return nodes.filter((node) => isVisible(node) && overlaps(node.bounds, area) && contains(area, center(node.bounds)));
}

export function collectLabels(nodes: UiNode[], area: Bounds, selector: string): string[] {
  const matches = nodesIn(nodes, area).filter((node) =>
    [role(node), node.resourceId, node.resourceId.split("/").at(-1), node.text, node.description].includes(selector));
  return matches.flatMap((node) => {
    const inner = nodes.filter((child) => isInside(nodes, child, node));
    const labels = [node, ...inner].map((each) => each.text || each.description).filter(Boolean);
    return labels.length ? [[...new Set(labels)].join(" | ")] : [];
  });
}

const MAX_ITEMS_CUT_AT_AN_EDGE = 4;

export function joinPages(first: string[], second: string[]): { items: string[]; joined: boolean } {
  if (!first.length || !second.length) return { items: [...first, ...second], joined: true };
  for (let cut = 0; cut <= MAX_ITEMS_CUT_AT_AN_EDGE; cut++) {
    let best: { items: string[]; shared: number } | undefined;
    for (let cutFromFirst = 0; cutFromFirst <= cut; cutFromFirst++) {
      const above = first.slice(0, first.length - cutFromFirst);
      const below = second.slice(cut - cutFromFirst);
      for (let shared = Math.min(above.length, below.length); shared > (best?.shared ?? 0); shared--) {
        if (above.slice(-shared).every((item, index) => item === below[index])) {
          best = { items: [...above, ...below.slice(shared)], shared };
        }
      }
    }
    if (best) return { items: best.items, joined: true };
  }
  return { items: [...first, ...second], joined: false };
}

export function touchPoint(nodes: UiNode[], node: UiNode): Point {
  const receiver = touchNode(nodes, node);
  if (!isVisible(node) || !isVisible(receiver)) throw new UserError(`${formatNode(node)} has no visible area`);
  const point = center(receiver.bounds);
  const otherControlAtCentre = nodes.some(
    (other) => other.clickable && isInside(nodes, other, receiver) && contains(other.bounds, point),
  );
  if (otherControlAtCentre && !accepts(receiver)) {
    throw new UserError(`${formatNode(node)} is a container, and another element is at its centre. Choose that element.`);
  }
  return otherControlAtCentre ? center(node.bounds) : point;
}

export function scrollBounds(nodes: UiNode[], target?: UiNode): Bounds {
  if (target) {
    for (let at: UiNode | undefined = target; at; at = parentOf(nodes, at)) if (at.scrollable) return at.bounds;
    return target.bounds;
  }
  const area = ({ x1, y1, x2, y2 }: Bounds) => (x2 - x1) * (y2 - y1);
  const lists = nodes.filter((node) => node.scrollable && isVisible(node));
  const largestList = lists.sort((a, b) => area(b.bounds) - area(a.bounds))[0] ?? nodes[0];
  if (!largestList) throw new UserError("the screen has no nodes to scroll");
  return largestList.bounds;
}
