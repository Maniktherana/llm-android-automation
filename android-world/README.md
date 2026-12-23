# AndroidWorld benchmark

This directory runs Google's [AndroidWorld](https://github.com/google-research/android_world) benchmark with the pi agent and the droidpilot tools. AndroidWorld gives the agent a goal in a real Android app. Then its own evaluator reads the device state and decides if the goal is complete.

## Quick start

You need the Android SDK (with the emulator), `git`, `uv`, `ffmpeg`, `bun` and Node.js. The setup script tells you which one is missing.

Run these commands in the project's root directory:

```sh
export DROIDPILOT_PROVIDER=openai
export DROIDPILOT_MODEL=gpt-6-luna
export OPENAI_API_KEY=<your key>

./run.sh android-world          # setup, five smoke tasks, scores
./run.sh android-world full     # all 116 tasks, scores
```

You can use any provider and model that pi supports. `DROIDPILOT_THINKING` sets the thinking level. The default is `high`.

A run uses paid model calls. Run the five smoke tasks before the full suite.

## What the setup does

`setup.sh` does only the steps that are missing, so you can run it again.

1. It checks the necessary programs.
2. It clones AndroidWorld at a fixed commit into `android_world/`.
3. It makes a Python 3.11 environment in `.venv/` from `requirements.lock`.
4. It creates the virtual device `AndroidWorldAvd` (Pixel 6, API 33) if it does not exist. It does not change or delete an existing one.
5. It starts the emulator without a window. It uses port 5554, or the next free port if another emulator is open.
6. It installs and prepares the AndroidWorld apps if they are not ready. The first time, this takes several minutes.

If the Android licenses are not accepted, the script stops and shows the command that accepts them.

| Variable | Use |
| --- | --- |
| `BENCH_SHOW_EMULATOR=1` | Show the emulator window |
| `BENCH_CONSOLE_PORT` | Use this emulator port |
| `BENCH_AVD` | Use another virtual device |

Do not use this emulator during a run.

## Resume a run

If a run stops, run the same command again. It continues the latest incomplete run that has the same settings. A task with a result does not run again. A task that was interrupted starts again, and the files of the interrupted attempt stay in `tasks/<task>.interrupted-<n>`.

A failed task, a timeout or a crash in one task does not stop the run.

## Run other tasks

```sh
cd android-world
.venv/bin/python run.py --tasks MarkorCreateNote,SystemWifiTurnOff
.venv/bin/python run.py --check                 # no agent: each task must reset and score 0
.venv/bin/python score.py <run name>            # default: the latest run
.venv/bin/python audit.py <run name>
```

`run.py --help` shows the options for the seed, the time limit and the run name.

## How a task runs

1. AndroidWorld resets the app data and sets the device clock to 15 October 2023, 15:34 UTC.
2. `pi_agent.py` starts one pi process with the full goal. The prompt has the goal, the device clock and general rules. It has no hints for a specific task.
3. pi can call only the droidpilot tools. It has no shell and no access to files.
4. pi stops when it finishes, or after 15 minutes.
5. pi's last line is `RESULT: done`, `RESULT: failed` or `ANSWER: <answer>`. For question tasks, the answer goes to AndroidWorld's answer action.
6. AndroidWorld's evaluator gives the score.

Each task gets one attempt. The task parameters come from `task_random_seed` 30, which is AndroidWorld's default. Thus each run uses the same task instances.

There is one difference from a standard AndroidWorld agent. AndroidWorld counts single UI actions and has a step limit for each task. Here, one step is the full pi session, and the limit is time. Compare the results with other published results carefully.

AndroidWorld reads the screen with an accessibility service. Android disconnects this service when droidpilot reads the screen, and the service then crashes. For this reason, `pi_agent.py` stops the service while pi works. Before the evaluation, it starts the service again and waits for a current screen.

## Read the results

Each run has a directory `results/<run name>/`:

| File | Content |
| --- | --- |
| `results.md` | Summary and a table of all tasks |
| `summary.json`, `results.csv` | The same data for programs |
| `run.json` | Settings, versions, source hash, start and end times |
| `attempts.jsonl` | The start and end of each attempt |
| `tasks/<task>/` | Prompt, pi session log, tool trace and `record.json` |
| `checkpoints/` | AndroidWorld's own result files |

- **Success** means that AndroidWorld's evaluator gave the full score of 1.0.
- **Timeouts and infrastructure errors** count as failures. They also have their own lists.
- **Violation** means that the audit found something that is against the rules: a tool that is not a droidpilot tool, a forbidden argument, a changed clock, a changed app list or a reboot. The task keeps its score, and all output files show the violation.
- **Tokens** come from pi's session log. Cached input tokens are a separate number, because they cost less.
- **cost_usd** is pi's estimate from its price list. It is zero if pi has no price for the model.

The session logs contain screenshots and all model messages. `results/` is not in git. Look at the files before you share them.

## Time and token use

These numbers come from two runs of the five smoke tasks on 23 December 2026, with an Apple silicon Mac, `gpt-5.6-luna` and thinking level `high`.

| Run | Success | Agent time | Time with setup | Tokens | Cached tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 4 of 5 | 575 s | 698 s | 393,914 | 351,280 | 3,163 |
| 2 | 4 of 5 | 405 s | 442 s | 246,035 | 210,284 | 2,347 |

In both runs, `ClockStopWatchRunning` failed. The last screenshot shows a stopwatch that runs, but the adapter gave the evaluator an old screen. The adapter now waits for a current screen.

An estimate for all 116 tasks, from the average of these runs, is 3 to 4.5 hours and 6 to 9 million tokens, most of them cached. This is only an estimate. The smoke tasks are short, and many of the other tasks are longer. The upper limit for the agent time is 29 hours, if each task uses its full 15 minutes.

## Known limits

- The emulator is slow on a computer with a high load. Close other emulators before a full run.
- During setup, some AndroidWorld onboarding steps look for a dialog that a device does not always show. The script tries three times and then shows a warning with the app name.
