# LLM Android Automation

Give it a goal in plain English and an LLM works the Android emulator for you. It reads the screen, taps, types, and looks again after every step to see what happened.

I built this as my MCA minor project. The part I wrote is `droidpilot`, a set of Android tools for the open-source [pi](https://github.com/earendil-works/pi) agent.

You need an Android emulator, [Bun](https://bun.sh) and Node.js 22.19 or later.

```sh
git clone https://github.com/Maniktherana/llm-android-automation.git && cd llm-android-automation

export OPENAI_API_KEY=<your key>
./run.sh
```

That installs everything, picks up your running emulator (or boots your first virtual device), runs a set of short tasks and prints a score table. If something is missing, it prints the command that fixes it.

The tasks change settings on the emulator and put them back afterwards. The model calls go through your own key, so they cost you money.

## Commands

| Command | What it does |
| --- | --- |
| `./run.sh` | Runs the quick tasks and prints the scores |
| `./run.sh "Turn on dark mode"` | Runs one goal. Start here if you want to watch it work |
| `./run.sh test` | Runs the unit tests and the typecheck, with no emulator and no key |
| `./run.sh android-world` | Sets up AndroidWorld and runs five of its tasks |
| `./run.sh android-world full` | Runs all 116 AndroidWorld tasks. Run it again to resume |

A failed or slow task doesn't stop a run. It goes in the table and the next one starts.

## Picking a model

Set one of these keys and `run.sh` picks the model.

| Key | Provider and model |
| --- | --- |
| `OPENAI_API_KEY` | `openai`, `gpt-6-luna` |
| `ANTHROPIC_API_KEY` | `anthropic`, `claude-sonnet-5-5` |
| `GEMINI_API_KEY` | `google`, `gemini-3.8-flash` |
| `OPENROUTER_API_KEY` | `openrouter`, `openai/gpt-6-luna` |

For anything else that pi supports, name the provider and model yourself.

```sh
export DROIDPILOT_PROVIDER=mistral
export DROIDPILOT_MODEL=<model name>
export MISTRAL_API_KEY=<your key>
```

Use a model that accepts images. Without screenshots the agent is stuck on maps, drawings and anything else that has no accessibility tree. `DROIDPILOT_THINKING` sets the thinking level to `off`, `minimal`, `low`, `medium` or `high`.

## Picking a device

`run.sh` takes the first running emulator. To use a different one, or a physical phone, set its serial from `adb devices`.

```sh
export DROIDPILOT_SERIAL=<serial>
```

It never touches a physical phone unless you name it here. No virtual device yet? Create one in Android Studio's Device Manager, with Android 12 or later.

## How it works

```
goal --> pi (model loop) --> droidpilot tools --> adb --> Android
              ^                                              |
              +------ accessibility tree or screenshot ------+
```

The agent gets 14 tools, such as `observe`, `tap`, `fill` and `scroll`. It has no shell and no file access, so it can't pass a task by editing an app's database behind the screen. Every action reads the screen again and reports whether anything changed.

| Folder | What's in it |
| --- | --- |
| [pi-extension/](pi-extension/) | `droidpilot` itself, and the skill file that teaches the agent to use it |
| [pi-extension/tasks/](pi-extension/tasks/) | The quick tasks, scored from the device's real state and not from what the agent claims |
| [android-world/](android-world/) | The adapter that runs the same agent on Google's AndroidWorld benchmark |

## Where it struggles

- `adb` can only type ASCII. The tool refuses anything else, so no Hindi and no emoji.
- Android won't return the accessibility tree while the screen is moving. A running stopwatch is enough to block it, and the agent has to switch to screenshots and coordinates.
- Games and maps draw their own content and give no useful tree. Some secure screens give a black screenshot.
- Each step takes a few seconds, because Android waits for the screen to settle first.
- The agent makes mistakes, and sometimes says it's done when it isn't. Use an emulator, not the phone with your bank app on it.

## Credits

[pi](https://github.com/earendil-works/pi) by Mario Zechner (MIT) runs the model, and is installed as a pinned dependency. [AndroidWorld](https://github.com/google-research/android_world) by Google Research (Apache 2.0) is the benchmark, and the setup script downloads it.

This project is under the [MIT licence](LICENSE).
