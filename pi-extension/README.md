# droidpilot

A [pi](https://github.com/earendil-works/pi) extension that gives an LLM agent the tools to operate one Android device through `adb`.

## Tools

| Tool | Use |
| --- | --- |
| `observe` | Read the foreground app and the accessibility tree |
| `screenshot` | Give the model a picture of the screen |
| `tap`, `long-press` | Touch an element or a point |
| `type`, `fill` | Add text to a field, or replace its text |
| `press` | Press back, home, enter and other keys |
| `swipe`, `drag` | Move a finger between two targets, fast or slowly |
| `scroll` | Scroll a list by one page or to its end, and collect its items |
| `app` | List, launch or stop apps, or show the current app |
| `wait` | Wait until a text appears, a text goes, or the screen is stable |
| `device-info` | Screen size, Android version, device date and time |
| `device-logs` | Recent Android log lines |

A target is a ref from the latest tree (`@12`), a visible text, screen pixels (`540,1200`) or percent of the screen (`50%,90%`).

## Files

| File | Responsibility |
| --- | --- |
| `index.ts` | Registers the tools with pi |
| `pi.sh` | Starts pi with only this extension and its skill |
| `skills/droidpilot/SKILL.md` | Teaches the agent the observe, act, verify loop |
| `src/adb.ts` | Starts `adb`. Each call has a timeout |
| `src/tree.ts` | Changes the Android XML into a short tree, and finds the target of an action |
| `src/actions.ts` | The operations: observe, act, observe again |
| `src/trace.ts` | Optional debug log, off by default |
| `src/cli.ts` | The same operations as a command line, for debugging by hand |
| `tasks/` | The quick tasks and their scoring |
| `test/` | Unit tests on real screen dumps from an emulator |

## Rules that make it reliable

- **No old coordinates.** Before a tap on a ref, the tool reads the screen again. If the element moved, changed or is gone, the tap fails with `stale ref, observe again`.
- **No guesses.** If a text matches more than one element, the tool does nothing and lists the candidates.
- **Every action is checked.** The tool compares the screen before and after, and reports `changed`, `unchanged` or `changed: unknown`.
- **Nothing hangs.** Each `adb` call has a timeout, and retries have a limit.

## Start pi with the extension

From the root of the repository:

```sh
bun install
export DROIDPILOT_PROVIDER=openai DROIDPILOT_MODEL=gpt-6-luna OPENAI_API_KEY=<your key>
bun run agent -- "Turn on dark mode"
```

`pi.sh` turns off pi's built-in tools, other extensions, other skills and context files. It passes extra arguments to pi, for example `--print` or `--mode json`. Without a read tool, pi cannot open a skill file, so `pi.sh` adds the skill to the system prompt.

## Debug by hand

```sh
bun pi-extension/src/cli.ts observe
bun pi-extension/src/cli.ts tap "Network & internet"
bun pi-extension/src/cli.ts --help
```

After `bun link` in the root folder, the command is `droidpilot`. It uses the only running emulator, or the device in `-d` or `DROIDPILOT_SERIAL`.

To debug a run, set `DROIDPILOT_TRACE_DIR` to a folder outside the repository. It is off by default.
