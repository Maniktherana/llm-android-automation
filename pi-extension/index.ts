import {
  formatDimensionNote, resizeImage, truncateHead, truncateTail, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { DIRECTIONS, KEY_NAMES, Session, describe, type Result } from "./src/actions.ts";
import { Device, chooseSerial } from "./src/adb.ts";
import { startTrace } from "./src/trace.ts";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Outcome = Result & { image?: Content };

const oneOf = <Value extends string>(values: readonly Value[]) =>
  Type.Unsafe<Value>({ type: "string", enum: [...values] });

const target = (use: string) =>
  Type.String({ description: `${use}: a ref such as "@12" from the latest tree, visible text, "x,y" in pixels, or "50%,90%" of the screen` });

export default function (pi: ExtensionAPI) {
  function tool<Schema extends TSchema>(
    name: string,
    description: string,
    parameters: Schema,
    action: (session: Session, params: Static<Schema>) => Promise<Outcome>,
  ): void {
    pi.registerTool({
      name,
      label: name,
      description,
      promptSnippet: description,
      parameters,
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const trace = startTrace("tool", [name, JSON.stringify(params)]);
        try {
          trace.serial = process.env.DROIDPILOT_SERIAL || null;
          trace.serial = await chooseSerial();
          const { text, changed, image } = await action(new Session(new Device(trace.serial)), params);
          trace.finish(0, changed);
          const content: Content[] = [{ type: "text", text: truncateHead(text).content }];
          if (image) content.push(image);
          return { content, details: { changed } };
        } catch (error) {
          trace.finish(1, null, error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    });
  }

  const say = (text: string): Outcome => ({ text, changed: null });

  tool(
    "observe",
    "Read the current Android screen: the foreground app and a compact accessibility tree with refs",
    Type.Object({ all: Type.Optional(Type.Boolean({ description: "Show every node, also layout wrappers" })) }),
    async (session, { all }) => say(describe(await session.observe(), all)),
  );

  tool("screenshot", "Take a picture of the current Android screen", Type.Object({}), async (session) => {
    const { image, width, height } = await session.screenshot();
    const small = await resizeImage(image, "image/png", { maxWidth: 1568, maxHeight: 1568 });
    if (!small) throw new Error("the screenshot could not be prepared for the model");
    const text = [`screen: ${width}x${height} px`, formatDimensionNote(small)].filter(Boolean).join("\n");
    return { ...say(text), image: { type: "image", data: small.data, mimeType: small.mimeType } };
  });

  const duration = (standard: number) =>
    Type.Optional(Type.Integer({ minimum: 50, maximum: 10_000, description: `Milliseconds. Default ${standard}` }));

  tool("tap", "Tap one element or point", Type.Object({ target: target("What to tap") }), (session, params) =>
    session.tap(params.target),
  );

  tool(
    "long-press",
    "Press and hold one element or point",
    Type.Object({ target: target("What to press"), duration: duration(1000) }),
    (session, params) => session.longPress(params.target, params.duration),
  );

  const entry = Type.Object({
    text: Type.String({ description: "The exact text, in ASCII. A new line presses Enter" }),
    into: Type.Optional(target("The field. Default: the focused field")),
    submit: Type.Optional(Type.Boolean({ description: "Press Enter after the text" })),
  });

  tool("type", "Type text at the end of a field", entry, (session, { text, ...options }) => session.type(text, options));

  tool("fill", "Replace all the text of a field", entry, (session, { text, ...options }) => session.fill(text, options));

  tool("press", "Press one Android button or key", Type.Object({ name: oneOf(KEY_NAMES) }), (session, { name }) =>
    session.press(name),
  );

  tool(
    "swipe",
    "Move one finger from one target to another. The content moves with the finger",
    Type.Object({ from: target("Start"), to: target("End"), duration: duration(300) }),
    (session, params) => session.swipe(params.from, params.to, params.duration),
  );

  tool(
    "drag",
    "Move one finger slowly between two targets, for a slider, a drawing or a reorder",
    Type.Object({ from: target("Start"), to: target("End"), duration: duration(800) }),
    (session, params) => session.drag(params.from, params.to, params.duration),
  );

  tool(
    "scroll",
    "Scroll a list, one page or to its end, and optionally collect its items. down shows content that is further down",
    Type.Object({
      direction: oneOf(DIRECTIONS),
      in: Type.Optional(target("The list to scroll. Default: the largest list")),
      amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 90, description: "Percent of the list to move in each page. Default 40" })),
      to_end: Type.Optional(Type.Boolean({ description: "Continue until the list stops moving" })),
      collect: Type.Optional(Type.String({ description: 'Return the matching items of all pages: a role such as "text" or "checkbox", a resource id, or an exact label' })),
      max_pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Page limit for to_end. Default 30" })),
    }),
    (session, { direction, to_end, max_pages, ...options }) =>
      session.scroll(direction, { ...options, toEnd: to_end, maxPages: max_pages }),
  );

  tool(
    "app",
    "List launchable apps, show the current app, or launch or stop an app",
    Type.Object({
      action: oneOf(["list", "current", "launch", "stop"]),
      package: Type.Optional(Type.String({ description: "Package name, for launch and stop" })),
    }),
    (session, params) => session.app(params.action, params.package),
  );

  tool(
    "wait",
    "Wait until a text appears, a text goes, or the screen is stable. Give exactly one condition",
    Type.Object({
      for: Type.Optional(Type.String({ description: "Wait until this text appears" })),
      gone: Type.Optional(Type.String({ description: "Wait until this text goes" })),
      stable: Type.Optional(Type.Boolean({ description: "Wait until two reads of the screen are equal" })),
      timeout: Type.Optional(Type.Integer({ minimum: 100, maximum: 120_000, description: "Milliseconds. Default 10000" })),
    }),
    (session, params) => session.wait(params),
  );

  tool(
    "device-info",
    "Show the screen size, density, Android version, and the date and time on the device",
    Type.Object({}),
    async (session) => say(await session.device.info()),
  );

  tool(
    "device-logs",
    "Read recent Android log lines",
    Type.Object({
      app: Type.Optional(Type.String({ description: "Only this running app, by package name" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Default 100" })),
    }),
    async (session, params) => say(truncateTail(await session.deviceLogs(params.limit, params.app)).content),
  );
}
