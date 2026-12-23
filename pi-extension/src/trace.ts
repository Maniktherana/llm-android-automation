import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function startTrace(source: "tool" | "cli", argv: string[]) {
  const started = Date.now();
  return {
    serial: null as string | null,
    finish(exitCode: number, changed: boolean | null, error?: string): void {
      const dir = process.env.DROIDPILOT_TRACE_DIR;
      if (!dir) return;
      const line = JSON.stringify({
        ts: new Date(started).toISOString(),
        source,
        argv,
        serial: this.serial,
        exit_code: exitCode,
        duration_ms: Date.now() - started,
        changed,
        error,
      });
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "trace.jsonl"), `${line}\n`);
    },
  };
}
