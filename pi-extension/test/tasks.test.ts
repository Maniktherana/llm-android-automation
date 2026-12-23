import { expect, test } from "bun:test";
import { contactIds, parseAnswer, parseContactRows, parseDuration, parseNightMode, parsePiRun } from "../tasks/score.ts";

test("a duration must be the only one in the answer", () => {
  expect(parseDuration("10 minutes")).toBe(600_000);
  expect(parseDuration("After 30 sec of inactivity")).toBe(30_000);
  expect(parseDuration("5m")).toBe(parseDuration("300 seconds"));
  expect(parseDuration("5 minutes or 10 minutes")).toBeNull();
  expect(parseDuration("10")).toBeNull();
  expect(parseDuration("4 months")).toBeNull();
  expect(parseDuration("")).toBeNull();
});

test("the answer is the last ANSWER line, with or without bold", () => {
  expect(parseAnswer("ANSWER: 1 minute\nI checked again.\n**ANSWER:** 10 minutes")).toBe("10 minutes");
  expect(parseAnswer("The timeout is 10 minutes.")).toBe("");
});

test("night mode keeps schedule names, so that restore can put them back", () => {
  expect(parseNightMode("Night mode: custom_schedule")).toBe("custom_schedule");
  expect(() => parseNightMode("Error: unknown command")).toThrow();
});

const person = { name: "Ada Example", number: "555-0100" };
const row = (id: number, type: string, data: string, contact: string | number = id) =>
  `Row: 0 contact_id=${contact}, raw_contact_id=${id}, mimetype=vnd.android.cursor.item/${type}, data1=${data}`;

test("a contact counts only if one new contact has both the name and the number", () => {
  const split = parseContactRows([row(1, "name", person.name), row(2, "phone_v2", person.number)].join("\n"));
  expect(contactIds(split, person, new Set(), "both")).toEqual([]);
  const whole = parseContactRows([row(3, "name", person.name), row(3, "phone_v2", "(555) 0100")].join("\n"));
  expect(contactIds(whole, person, new Set(), "both")).toEqual(["3"]);
});

test("cleanup never selects a contact that was there before, or another person", () => {
  const rows = parseContactRows([row(1, "name", person.name), row(2, "name", "Someone, Else"), row(3, "phone_v2", person.number)].join("\n"));
  expect(contactIds(rows, person, new Set(["1"]), "either")).toEqual(["3"]);
});

test("a deleted contact that waits for sync does not count", () => {
  expect(parseContactRows(row(1, "name", person.name, "NULL"))).toEqual([]);
});

const assistant = (text: string, extra = {}) =>
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", model: "m", usage: { input: 10, output: 2, cacheRead: 5 }, content: [{ type: "text", text }], ...extra },
  });

test("a run cut off in the middle of a line still reports its calls and tokens", () => {
  const run = parsePiRun([assistant(""), '{"type":"tool_execution_start"}', assistant("ANSWER: done"), '{"type":"tool_exec'].join("\n"));
  expect(run).toMatchObject({ answer: "done", model: "m", toolCalls: 1, tokens: { input: 30, cached: 10, output: 4 }, error: null });
});

test("a model error counts only if the run did not recover from it", () => {
  const failed = assistant("", { stopReason: "error", errorMessage: "rate limit" });
  expect(parsePiRun(failed).error).toBe("rate limit");
  expect(parsePiRun(`${failed}\n${assistant("ANSWER: done")}`).error).toBeNull();
});
