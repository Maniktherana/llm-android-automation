
export interface ContactRow {
  id: string;
  kind: "name" | "phone" | "other";
  value: string;
}

export interface PiRun {
  answer: string;
  provider: string | null;
  model: string | null;
  thinking: string | null;
  toolCalls: number;
  tokens: { input: number; cached: number; output: number } | null;
  error: string | null;
}

export interface TaskResult {
  name: string;
  success: boolean;
  seconds: number;
  toolCalls: number | null;
  tokens: PiRun["tokens"];
  answer: string | null;
  error: string | null;
}

export function parseNightMode(output: string): string {
  const value = /Night mode: (\w+)/.exec(output)?.[1];
  if (!value) throw new Error(`cannot read the night mode from: ${output.slice(0, 100)}`);
  return value;
}

export function parseContactRows(output: string): ContactRow[] {
  const rows = output.matchAll(/^Row: \d+ contact_id=(\w+), raw_contact_id=(\d+), mimetype=(\S+), data1=(.*)$/gm);
  return [...rows]
    .filter((row) => row[1] !== "NULL")
    .map(([, , id = "", type = "", value = ""]) => ({
      id,
      kind: type.endsWith("/name") ? "name" : type.endsWith("/phone_v2") ? "phone" : "other",
      value,
    }));
}

export function contactIds(
  rows: ContactRow[],
  wanted: { name: string; number: string },
  before: Set<string> | undefined,
  match: "both" | "either",
): string[] {
  const digits = (text: string) => text.replace(/\D/g, "");
  const names = new Set(rows.filter((row) => row.kind === "name" && row.value.trim() === wanted.name).map((row) => row.id));
  const phones = new Set(rows.filter((row) => row.kind === "phone" && digits(row.value) === digits(wanted.number)).map((row) => row.id));
  const ids = match === "both" ? [...names].filter((id) => phones.has(id)) : [...new Set([...names, ...phones])];
  return ids.filter((id) => !before?.has(id));
}

export function parseDuration(text: string): number | null {
  const units = { s: 1_000, m: 60_000, h: 3_600_000 };
  const found = [...text.toLowerCase().matchAll(/(\d+(?:\.\d+)?)[\s-]*(s|m|h)(?:ec(?:ond)?|in(?:ute)?|r|our)?s?\b/g)];
  const values = new Set(found.map((match) => Number(match[1]) * units[match[2] as keyof typeof units]));
  return values.size === 1 ? [...values][0]! : null;
}

export function parseAnswer(reply: string): string {
  return [...reply.matchAll(/^[\s*]*ANSWER:[\s*]*(.*?)[\s*]*$/gim)].at(-1)?.[1] ?? "";
}

export function parsePiRun(output: string): PiRun {
  const run: PiRun = { answer: "", provider: null, model: null, thinking: null, toolCalls: 0, tokens: null, error: null };
  for (const line of output.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "tool_execution_start") run.toolCalls++;
    if (event?.type !== "message_end" || event.message?.role !== "assistant") continue;
    const { content, usage, provider, model, thinkingLevel, stopReason, errorMessage } = event.message;
    run.provider = provider ?? run.provider;
    run.model = model ?? run.model;
    run.thinking = thinkingLevel ?? run.thinking;
    run.error = stopReason === "error" ? (errorMessage ?? "the model request failed") : null;
    run.answer = parseAnswer((content ?? []).map((part: { type: string; text?: string }) => (part.type === "text" ? part.text : "")).join("\n"));
    if (usage) {
      run.tokens ??= { input: 0, cached: 0, output: 0 };
      run.tokens.input += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      run.tokens.cached += usage.cacheRead ?? 0;
      run.tokens.output += usage.output ?? 0;
    }
  }
  return run;
}

export function buildPrompt(goal: string): string {
  return [
    `Do this task on the connected Android device: ${goal}`,
    "Verify the result on the device before you finish.",
    'End your reply with one line: "ANSWER: " and then the answer to the question, or "done" if the task is not a question, or "failed" if you could not do it.',
  ].join("\n\n");
}

export function formatTable(results: TaskResult[]): string {
  const rows = results.map((result) => [
    result.name,
    result.success ? "pass" : "FAIL",
    String(result.seconds),
    String(result.toolCalls ?? "-"),
    result.tokens ? String(result.tokens.input + result.tokens.output) : "-",
    (result.error ?? "").split("\n")[0]!.slice(0, 80),
  ]);
  const table = [["task", "result", "seconds", "tool calls", "tokens", "error"], ...rows];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));
  return table.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}
