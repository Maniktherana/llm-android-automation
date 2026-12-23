import argparse
import json
import pathlib
import re
import sys

RESULTS = pathlib.Path(__file__).resolve().parent / 'results'
EXTENSION_SOURCE = pathlib.Path(__file__).resolve().parent.parent / 'pi-extension/index.ts'
DROIDPILOT_TOOLS = frozenset((
    'observe', 'screenshot', 'tap', 'long-press', 'type', 'fill', 'press', 'swipe',
    'drag', 'scroll', 'app', 'wait', 'device-info', 'device-logs'))
FORBIDDEN = re.compile(
    r'\badb\b|\bsqlite3?\b|\bcontent://|\bcontent (query|insert|update|delete|call)\b'
    r'|\bam (broadcast|start)\b|\bpm (install|uninstall|clear)\b|\breboot\b'
    r'|/data/data/|\$\(|`|[;&|]\s*\w', re.I)
MAX_CLOCK_SHIFT_SEC = 60


def tool_calls(task_dir: pathlib.Path):
  for path in sorted((task_dir / 'session').rglob('*.jsonl')):
    for line in path.read_text(errors='replace').splitlines():
      try:
        message = json.loads(line).get('message') or {}
      except json.JSONDecodeError:
        continue
      if message.get('role') == 'assistant':
        for part in message.get('content') or []:
          if isinstance(part, dict) and part.get('type') == 'toolCall':
            yield part.get('name'), part.get('arguments') or {}


def audit_task(task_dir: pathlib.Path) -> list[str]:
  found = []
  for name, arguments in tool_calls(task_dir):
    if name not in DROIDPILOT_TOOLS:
      found.append(f'tool that is not a droidpilot tool: {name}')
      continue
    free_text = {'type': {'text', 'into'}, 'fill': {'text', 'into'}, 'wait': {'for', 'gone'}}.get(name, set())
    if name in ('tap', 'long-press', 'swipe', 'drag', 'scroll'):
      free_text = set(arguments)
    checked = json.dumps({k: v for k, v in arguments.items() if k not in free_text})
    match = FORBIDDEN.search(checked)
    if match:
      found.append(f'forbidden argument in {name}: {match[0]}')
  record_file = task_dir / 'record.json'
  if record_file.exists():
    record = json.loads(record_file.read_text())
    if abs(record.get('clock_shift_sec') or 0) > MAX_CLOCK_SHIFT_SEC:
      found.append(f'device clock changed by {record["clock_shift_sec"]} s')
    if record.get('rebooted'):
      found.append('device rebooted')
    if record.get('packages_changed'):
      found.append('installed apps changed: ' + ', '.join(record['packages_changed']))
    if record.get('model_calls') and not (task_dir / 'session').exists():
      found.append('the session log is missing')
  return list(dict.fromkeys(found))


def audit_run(run_dir: pathlib.Path) -> dict[str, list[str]]:
  registered = set(re.findall(r'\btool\(\s*"([\w-]+)"', EXTENSION_SOURCE.read_text()))
  if registered != DROIDPILOT_TOOLS:
    print(f'NOTE: the extension registers other tools than audit.py expects: '
          f'{sorted(registered ^ DROIDPILOT_TOOLS)}', file=sys.stderr)
  return {p.name: audit_task(p) for p in sorted((run_dir / 'tasks').iterdir())}


def main() -> None:
  parser = argparse.ArgumentParser(description='Find rule violations in the pi session logs of one run.')
  parser.add_argument('run_name')
  run_dir = RESULTS / parser.parse_args().run_name
  findings = audit_run(run_dir)
  for task, found in findings.items():
    calls = sum(1 for _ in tool_calls(run_dir / 'tasks' / task))
    print(f'{task}: {calls} tool calls, ' + ('; '.join(found) or 'no violation'))
  sys.exit(1 if any(findings.values()) else 0)


if __name__ == '__main__':
  main()
