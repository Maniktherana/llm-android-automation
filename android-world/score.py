import argparse
import csv
import json
import pathlib
import sys

import audit

RESULTS = pathlib.Path(__file__).resolve().parent / 'results'
COLUMNS = ('task', 'success', 'status', 'seconds', 'droidpilot_calls', 'input_tokens',
           'cached_tokens', 'output_tokens', 'total_tokens', 'cost_usd', 'violation', 'error')


def latest_run() -> pathlib.Path:
  runs = list(RESULTS.glob('*/run.json'))
  if not runs:
    sys.exit('There are no runs. Start one with run.py.')
  return max(runs, key=lambda p: json.loads(p.read_text())['start_time']).parent


def task_row(record: dict, violations: list[str]) -> dict:
  tokens = record.get('tokens') or {}
  error = record.get('infra_error') or (
      'time limit reached' if record.get('status') == 'timeout' else '')
  return {
      'task': record['task'], 'success': record['success'],
      'status': record.get('status') or 'infra_error',
      'seconds': record.get('pi_seconds'),
      'droidpilot_calls': record.get('droidpilot_calls'),
      'input_tokens': tokens.get('input', 0) + tokens.get('cacheWrite', 0),
      'cached_tokens': tokens.get('cacheRead', 0),
      'output_tokens': tokens.get('output', 0), 'total_tokens': tokens.get('total', 0),
      'cost_usd': round(record.get('cost_usd') or 0, 4),
      'violation': '; '.join(violations), 'error': error}


def score(run_dir: pathlib.Path) -> dict:
  run = json.loads((run_dir / 'run.json').read_text())
  findings = audit.audit_run(run_dir)
  records = [json.loads(p.read_text()) for p in sorted(run_dir.glob('tasks/*/record.json'))]
  rows = [task_row(r, findings[r['task']]) for r in records]
  successes = [r['task'] for r in rows if r['success']]
  planned = run['config']['tasks']
  timed = [r['seconds'] for r in rows if r['seconds'] is not None]
  count = max(len(rows), 1)
  total = lambda key: sum(r[key] or 0 for r in rows)
  notes_file = run_dir / 'notes.txt'
  notes = notes_file.read_text().strip().splitlines() if notes_file.exists() else []
  summary = {
      'run_name': run['run_name'], 'start_time': run['start_time'],
      'end_time': run['end_time'], 'config': run['config'],
      'versions': run['segments'][-1]['versions'], 'segments': len(run['segments']),
      'tasks_planned': len(planned), 'tasks_attempted': len(rows),
      'complete': len(rows) == len(planned),
      'successes': len(successes),
      'success_rate_of_attempted': round(len(successes) / count, 4),
      'successes_without_violation': sum(r['success'] and not r['violation'] for r in rows),
      'mean_androidworld_score': round(sum(r['score'] for r in records) / count, 4),
      'failed_tasks': [r['task'] for r in rows if not r['success']],
      'timeouts': [r['task'] for r in rows if r['status'] == 'timeout'],
      'infrastructure_errors': [r['task'] for r in rows if r['status'] == 'infra_error'
                                or r['error'] and r['status'] != 'timeout'],
      'violations': {k: v for k, v in findings.items() if v},
      'interrupted_attempts': sorted(p.name for p in run_dir.glob('tasks/*.interrupted-*')),
      'tasks_not_attempted': sorted(set(planned) - {r['task'] for r in rows}),
      'mean_seconds_per_task': round(sum(timed) / max(len(timed), 1), 1),
      'total_agent_seconds': round(sum(timed), 1),
      'total_seconds_with_setup': round(sum(r['total_seconds'] for r in records), 1),
      'tokens': {k: total(k) for k in
                 ('input_tokens', 'cached_tokens', 'output_tokens', 'total_tokens')},
      'cost_usd': round(total('cost_usd'), 4), 'notes': notes, 'tasks': rows}
  (run_dir / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
  with open(run_dir / 'results.csv', 'w', newline='') as file:
    writer = csv.DictWriter(file, COLUMNS)
    writer.writeheader()
    writer.writerows(rows)
  (run_dir / 'results.md').write_text(markdown(summary))
  return summary


def markdown(s: dict) -> str:
  config = s['config']
  names = lambda items: ', '.join(items) or 'none'
  lines = [
      f'# AndroidWorld results: {s["run_name"]}', '',
      f'{s["successes"]} of {s["tasks_attempted"]} attempted tasks succeeded '
      f'({s["success_rate_of_attempted"]:.1%}).', '']
  if not s['complete']:
    lines += [f'**This run is not complete.** {s["tasks_attempted"]} of '
              f'{s["tasks_planned"]} planned tasks have a result.', '']
  lines += [f'> Note: {note}\n' for note in s['notes']]
  lines += [
      f'- Model: {config["model"]}, thinking level {config["thinking"]}',
      f'- Task random seed: {config["task_random_seed"]}',
      f'- Time limit: {config["time_limit_sec"]} s for each task, one attempt',
      f'- Mean AndroidWorld score: {s["mean_androidworld_score"]:.3f}',
      f'- Successes without a rule violation: {s["successes_without_violation"]}',
      f'- Timeouts (counted as failures): {names(s["timeouts"])}',
      '- Infrastructure errors (counted as failures): '
      f'{names(s["infrastructure_errors"])}',
      f'- Rule violations: {names(s["violations"])}',
      f'- Interrupted attempts: {names(s["interrupted_attempts"])}',
      f'- Total tokens: {s["tokens"]["total_tokens"]:,} '
      f'({s["tokens"]["cached_tokens"]:,} cached)', '',
      '| Task | Success | Seconds | Device calls | Tokens | Violation | Error |',
      '|---|---|---:|---:|---:|---|---|']
  cell = lambda text: str(text or '').replace('|', '\\|').replace('\n', ' ')
  for r in s['tasks']:
    seconds = '' if r['seconds'] is None else f'{r["seconds"]:.0f}'
    lines.append(
        f'| {r["task"]} | {"yes" if r["success"] else "no"} | {seconds} '
        f'| {cell(r["droidpilot_calls"])} | {r["total_tokens"]:,} '
        f'| {cell(r["violation"])} | {cell(r["error"])} |')
  return '\n'.join(lines) + '\n'


def main() -> None:
  parser = argparse.ArgumentParser(description='Write summary.json, results.csv and results.md for one run.')
  parser.add_argument('run_name', nargs='?', help='Default: the latest run.')
  args = parser.parse_args()
  run_dir = RESULTS / args.run_name if args.run_name else latest_run()
  score(run_dir)
  print((run_dir / 'results.md').read_text())
  print(f'Files: {run_dir}')


if __name__ == '__main__':
  main()
