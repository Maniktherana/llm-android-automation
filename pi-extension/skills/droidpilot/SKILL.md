---
name: droidpilot
description: Observe and operate an Android device with the droidpilot tools. Use for every task that must be done in an Android app or in Android settings, such as opening apps, reading the screen, tapping, typing and scrolling.
---

# Operate Android with the droidpilot tools

You control one Android device. Your only tools are the device tools below. Call one tool at a time, because each tool reads or changes the same screen.

## The loop

1. Observe. Read the current screen with `observe`.
2. Act. Do one action.
3. Verify. Each action returns `changed` or `unchanged` and the new tree. Read it before the next action. You do not need a second `observe`.

Repeat until the goal is done. Then verify the final state (see "Finish").

## Read the tree

```
foreground: com.example.app/com.example.app.MainActivity
@8 list #items [scrollable]
  @9 group [clickable]
    @11 text "Groceries" #title
    @13 switch #enabled [clickable, unchecked]
```

- `@11` is a ref. It is valid only for the latest tree.
- Quoted text is visible text. `desc=` is the label of an icon. `hint=` is the hint of a field. `#title` is the resource id.
- States are in brackets. Read `checked` and `unchecked` to know the state of a switch.
- The tree shows only what is on the screen now. Scroll to find more.

## Targets

`tap`, `long-press`, `swipe`, `drag`, `into` and `in` accept four kinds of target:

- `"@11"`: a ref from the latest tree. This is the most exact target.
- `"Groceries"`: visible text or description. It must match one place only.
- `"540,1200"`: screen pixels. Use this only when the tree does not show the item.
- `"50%,90%"`: percent of the screen width and height.

## Tools

| Tool | Example arguments |
| --- | --- |
| `observe` | `{}`, or `{"all": true}` to show every node |
| `screenshot` | `{}` |
| `tap` | `{"target": "@11"}` |
| `long-press` | `{"target": "Groceries"}` |
| `type` | `{"text": " and bread", "into": "@14"}` |
| `fill` | `{"text": "Milk & eggs", "into": "@14", "submit": true}` |
| `press` | `{"name": "back"}` (also home, enter, app-switch, delete, tab) |
| `swipe` | `{"from": "50%,80%", "to": "50%,30%", "duration": 400}` |
| `drag` | `{"from": "@21", "to": "95%,20%"}` |
| `scroll` | `{"direction": "down", "in": "@8"}` |
| `scroll` (full list) | `{"direction": "down", "to_end": true, "collect": "text"}` |
| `app` | `{"action": "launch", "package": "com.example.app"}` |
| `wait` | `{"for": "Saved", "timeout": 20000}`, `{"gone": "Loading"}` or `{"stable": true}` |
| `device-info` | `{}` |
| `device-logs` | `{"app": "com.example.app", "limit": 50}` |

- `app` with `{"action": "list"}` gives the package names. Use it before you launch an app that you do not know.
- `scroll` with `down` shows content that is further down.
- When you must read, count or compare a full list, start at its top and use `scroll` with `to_end` and `collect`. It returns the items of all pages in order. `collect` takes a role from the tree (`text`, `checkbox`, `button`), a resource id (`title`) or an exact label. If the result says that the end was not reached, continue.
- `type` adds to the end of the existing text. `fill` replaces it. Without `into`, they use the focused field. `submit` presses Enter after the text.
- `drag` is slow. Use it for sliders, drawings and reordering.
- After `press` with `app-switch`, the tree can still show the earlier app. Take a screenshot.
- Use `device-info` when the goal depends on the current date or time. The device clock can differ from the date that you expect.

## When to use a screenshot

Use `screenshot` when the tree is not enough: a canvas, a chart, a map, a picture, colours, icons without a label, or an empty tree.

Coordinates for `tap` and `swipe` are full screen pixels. If the picture is smaller than the screen, the result gives a factor. Multiply your picture coordinates by that factor.

## Recover from problems

- `stale ref, observe again`: the screen is different from the tree that you used. Call `observe` and use a new ref.
- `N nodes match`: nothing was done. Choose one ref from the list in the message.
- `no node on this screen matches`: scroll, or check that you are on the correct screen.
- `the screen keeps changing`: an animation, timer or video is running, so there is no tree. Take a screenshot and tap with coordinates. Refs work again when the movement stops.
- `changed: unknown`: the action was sent, but its effect was not measured. Look at the screen before you repeat it.
- `unchanged`: the action had no visible effect. Do not repeat it more than once. Check that the target is enabled, wait for loading, close the keyboard with `press` and `back`, or use another route. An `unchanged` scroll means that you are at the end of the list.
- `no text field has focus`: give the field in `into`.
- `cannot type`: only ASCII characters can be typed. Look for a suggestion or a picker in the app that gives the character.
- A dialog that you did not expect: read it, and answer it as the goal requires.

## Finish

Before you say that the goal is done:

1. Save the change if the app has a save or confirm button.
2. Open the place that shows the result and read it with `observe`.
3. Compare every detail with the goal: names, numbers, dates, on or off.

If a detail is wrong, correct it. If you cannot finish, say what is done and what is not. Do not claim success that you did not see on the screen. If the goal asks a question, answer it from what you read on the screen.

## Rules

- Work only through the user interface of the app.
- Never use raw adb, sqlite, content providers or file writes to complete a goal through a back door.
- Do not install apps or change settings that the goal does not mention.
