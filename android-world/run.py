import argparse
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import time

os.environ['GRPC_VERBOSITY'] = 'NONE'
os.environ['GRPC_ENABLE_FORK_SUPPORT'] = '0'

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
RESULTS = HERE / 'results'
EXTENSION = ROOT / 'pi-extension'
PORT_FILE = HERE / '.emulator-port'
CONSOLE_PORT = int(PORT_FILE.read_text()) if PORT_FILE.exists() else 5554
GRPC_PORT = CONSOLE_PORT + 3000
SMOKE_TASKS = (
    'ContactsAddContact', 'ClockStopWatchRunning', 'SystemBluetoothTurnOff',
    'FilesDeleteFile', 'SimpleCalendarEventsOnDate')


def now() -> str:
  return datetime.datetime.now().astimezone().isoformat(timespec='seconds')


def output(*command, cwd=None) -> str:
  result = subprocess.run(command, cwd=cwd, capture_output=True, text=True, check=False)
  return (result.stdout or result.stderr).strip()


def write_json(path: pathlib.Path, data) -> None:
  temporary = path.with_suffix('.tmp')
  temporary.write_text(json.dumps(data, indent=2, default=str) + '\n')
  temporary.replace(path)


def source_hash() -> str:
  names = output('git', 'ls-files', '--cached', '--others', '--exclude-standard',
                 'pi-extension', 'android-world', cwd=ROOT).splitlines()
  digest = hashlib.sha256()
  for name in sorted(set(names)):
    if (ROOT / name).is_file():
      digest.update(f'{name}\0'.encode() + (ROOT / name).read_bytes() + b'\0')
  return digest.hexdigest()


def lock_emulator():
  lock = open(HERE / '.lock', 'w')
  try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
  except BlockingIOError:
    sys.exit('Another AndroidWorld run or setup uses the emulator. Wait until it ends.')
  return lock


def find_sdk() -> pathlib.Path:
  for value in (os.environ.get('ANDROID_HOME'), os.environ.get('ANDROID_SDK_ROOT'),
                '~/Library/Android/sdk', '~/Android/Sdk'):
    if value and (pathlib.Path(value).expanduser() / 'platform-tools/adb').exists():
      return pathlib.Path(value).expanduser()
  sys.exit('The Android SDK was not found. Set ANDROID_HOME.')


def parse_args():
  parser = argparse.ArgumentParser(description='Run AndroidWorld tasks with pi and the droidpilot tools.')
  which = parser.add_mutually_exclusive_group()
  which.add_argument('--smoke', action='store_true', help='The five smoke tasks.')
  which.add_argument('--all', action='store_true', help='All 116 tasks.')
  which.add_argument('--tasks', help='Comma-separated task names.')
  parser.add_argument('--check', action='store_true',
                      help='Reset and evaluate the tasks with no agent.')
  env = os.environ.get
  parser.add_argument('--run-name', help='Use the name of an existing run to resume it.')
  parser.add_argument('--provider', default=env('DROIDPILOT_PROVIDER'),
                      help='Default: DROIDPILOT_PROVIDER.')
  parser.add_argument('--model', default=env('DROIDPILOT_MODEL'),
                      help='Default: DROIDPILOT_MODEL.')
  parser.add_argument('--thinking', default=env('DROIDPILOT_THINKING') or 'high',
                      help='Default: DROIDPILOT_THINKING, or high.')
  parser.add_argument('--seed', type=int, default=30,
                      help="AndroidWorld's task_random_seed. Default: 30.")
  parser.add_argument('--time-limit', type=int, default=900, help='Seconds per task.')
  args = parser.parse_args()
  if not (args.check or args.smoke or args.all or args.tasks):
    parser.error('choose --smoke, --all, --tasks or --check')
  return args


def choose_run_name(prefix: str, config: dict) -> str:
  runs = []
  for path in RESULTS.glob(f'{prefix}-*/run.json'):
    run = json.loads(path.read_text())
    if run['config'] == config:
      done = len(list(path.parent.glob('tasks/*/record.json')))
      runs.append((run['start_time'], path.parent.name, done == len(config['tasks'])))
  if runs:
    _, name, complete = max(runs)
    if not complete:
      return name
    if prefix == 'full':
      print(f'The full run {name} is already complete. To start another one, '
            'give a new --run-name.')
      sys.exit(0)
  return datetime.datetime.now().strftime(f'{prefix}-%Y%m%d-%H%M%S')


def main() -> None:
  args = parse_args()
  if not args.check and not (args.provider and args.model):
    sys.exit('Set DROIDPILOT_PROVIDER and DROIDPILOT_MODEL. See README.md.')
  lock = lock_emulator()
  adb = str(find_sdk() / 'platform-tools/adb')
  serial = f'emulator-{CONSOLE_PORT}'

  def device_ready() -> bool:
    return output(adb, '-s', serial, 'shell', 'getprop', 'sys.boot_completed') == '1'

  if not device_ready():
    sys.exit(f'{serial} is not ready. Run setup.sh to start the emulator.')

  terminal = os.fdopen(os.dup(1), 'w', buffering=1)
  log = open(HERE / 'run.log', 'ab', buffering=0)
  os.dup2(log.fileno(), 1)
  sys.stdout.reconfigure(line_buffering=True)
  if not args.check:
    os.dup2(log.fileno(), 2)

  def say(text: str) -> None:
    print(text, file=terminal, flush=True)

  try:
    run_tasks(args, adb, serial, device_ready, say)
  except SystemExit as error:
    if isinstance(error.code, str):
      say(error.code)
      sys.exit(1)
    raise
  except Exception as error:
    say(f'ERROR: {error!r}. See {log.name}.')
    raise


def check_without_agent(suite, env, say) -> None:
  bad = 0
  for name, (task,) in suite.items():
    start = time.time()
    try:
      task.initialize_task(env)
      score = task.is_successful(env)
      task.tear_down(env)
      note, bad = f'score with no agent: {score}', bad + (score != 0)
    except Exception as error:
      note, bad = f'ERROR {error!r}', bad + 1
    say(f'{name}: {note} ({time.time() - start:.0f} s)')
  sys.exit(1 if bad else 0)


def run_tasks(args, adb, serial, device_ready, say) -> None:
  from android_world import checkpointer as checkpointer_lib
  from android_world import constants
  from android_world import episode_runner
  from android_world import registry
  from android_world import suite_utils
  from android_world.env import env_launcher
  import pi_agent

  tasks = list(SMOKE_TASKS)
  if args.all:
    tasks = None
  elif args.tasks:
    tasks = [t.strip() for t in args.tasks.split(',') if t.strip()]

  family = registry.TaskRegistry.ANDROID_WORLD_FAMILY
  suite = suite_utils.create_suite(
      registry.TaskRegistry().get_registry(family), n_task_combinations=1,
      seed=args.seed, tasks=tasks)

  def connect():
    return env_launcher.load_and_setup_env(
        console_port=CONSOLE_PORT, adb_path=adb, grpc_port=GRPC_PORT)

  if args.check:
    check_without_agent(suite, connect(), say)

  config = {
      'tasks': list(suite), 'provider': args.provider, 'model': args.model,
      'thinking': args.thinking, 'task_random_seed': args.seed,
      'time_limit_sec': args.time_limit, 'attempts_per_task': 1}
  skill = EXTENSION / 'skills/droidpilot/SKILL.md'
  pi_package = ROOT / 'node_modules/@earendil-works/pi-coding-agent/package.json'
  if not pi_package.exists():
    sys.exit('pi is not installed. Run `bun install` in the project directory.')
  versions = {
      'project_commit': output('git', 'rev-parse', 'HEAD', cwd=ROOT),
      'source_sha256': source_hash(),
      'uncommitted_files': output('git', 'status', '--porcelain', cwd=ROOT).splitlines(),
      'pi_version': json.loads(pi_package.read_text())['version'], 'pi_source': 'project',
      'skill_sha256': hashlib.sha256(skill.read_bytes()).hexdigest(),
      'prompt_sha256': hashlib.sha256(pi_agent.PROMPT.encode()).hexdigest(),
      'android_world_commit': output('git', 'rev-parse', 'HEAD', cwd=HERE / 'android_world'),
      'device_fingerprint': output(
          adb, '-s', serial, 'shell', 'getprop', 'ro.build.fingerprint'),
      'serial': serial}

  prefix = 'full' if args.all else 'smoke' if args.smoke else 'tasks'
  run_name = args.run_name or choose_run_name(prefix, config)
  run_dir = RESULTS / run_name
  run_file = run_dir / 'run.json'
  if run_file.exists():
    run = json.loads(run_file.read_text())
    if run['config'] != config:
      sys.exit(f'The run {run_name} has different settings. Use a new --run-name.')
    if run['segments'][-1]['versions'] != versions:
      say('NOTE: files changed after the last part of this run. run.json records both versions.')
  else:
    run = {'run_name': run_name, 'start_time': now(), 'config': config, 'segments': []}
  (run_dir / 'tasks').mkdir(parents=True, exist_ok=True)
  segment = {'start_time': now(), 'end_time': None, 'versions': versions, 'stop_reason': None}
  run['segments'].append(segment)
  run['end_time'] = None
  write_json(run_file, run)
  attempts = open(run_dir / 'attempts.jsonl', 'a', buffering=1)
  say(f'Run {run_name}: {len(suite)} tasks, {args.model}, thinking {args.thinking}')

  if sys.platform == 'darwin':
    subprocess.Popen(['caffeinate', '-i', '-w', str(os.getpid())])

  agent = pi_agent.PiAgent(connect(), pi_agent.PiConfig(
      launch_script=EXTENSION / 'pi.sh', adb=adb, provider=args.provider, model=args.model,
      thinking=args.thinking, time_limit_sec=args.time_limit, serial=serial))

  def run_one_session(task):
    return episode_runner.run_episode(
        goal=task.goal, agent=agent, max_n_steps=1,
        start_on_home_screen=task.start_on_home_screen)

  checkpointer = checkpointer_lib.IncrementalCheckpointer(str(run_dir / 'checkpoints'))
  fields = constants.EpisodeConstants
  stop_reason = 'complete'
  try:
    for number, (name, instances) in enumerate(suite.items(), 1):
      progress = f'[{number}/{len(suite)}] {name}:'
      task_dir = run_dir / 'tasks' / name
      record_file = task_dir / 'record.json'
      if record_file.exists():
        say(f'{progress} already has a result, skipped')
        continue
      if not device_ready():
        say('The emulator is not ready. Starting it again.')
        subprocess.run(['bash', str(HERE / 'setup.sh'), '--emulator-only'], check=False)
        if not device_ready():
          stop_reason = f'{serial} did not start again'
          break
        agent.env = connect()
      if task_dir.exists():
        old = len(list(task_dir.parent.glob(f'{name}.interrupted-*')))
        task_dir.rename(task_dir.with_name(f'{name}.interrupted-{old + 1}'))
      task_dir.mkdir()
      attempts.write(json.dumps({'time': now(), 'task': name, 'event': 'start'}) + '\n')

      task = instances[0]
      notes = []
      original_tear_down = task.tear_down
      def tear_down(env, original=original_tear_down, notes=notes):
        try:
          original(env)
        except Exception as error:
          notes.append(f'tear_down: {error!r}')
      task.tear_down = tear_down
      agent.task_dir, agent.last_record = task_dir, None
      started = time.time()
      episode = suite_utils._run_task_suite(
          suite_utils.Suite({name: instances}), run_one_session, agent.env,
          checkpointer=checkpointer, agent_name=agent.name,
          process_episodes_fn=lambda *a, **k: None)[-1]
      exception = episode[fields.EXCEPTION_INFO]
      pi_record = agent.last_record or {}
      infra_error = pi_record.get('infra_error')
      if exception:
        infra_error = 'AndroidWorld: ' + exception.strip().splitlines()[-1]
      score = 0.0 if exception else float(episode[fields.IS_SUCCESSFUL])
      record = {
          'task': name, 'goal': task.goal, 'seed': task.params.get('seed'),
          'score': score, 'success': score == 1.0,
          'total_seconds': round(time.time() - started, 1), 'finished': now(),
          **pi_record, 'infra_error': infra_error, 'exception': exception,
          'notes': notes, 'source_sha256': versions['source_sha256']}
      write_json(record_file, record)
      attempts.write(json.dumps({'time': now(), 'task': name, 'event': 'end'}) + '\n')
      say(f'{progress} {"PASS" if record["success"] else "FAIL"}, '
          f'{record.get("status", "infra_error")}, {record.get("pi_seconds", 0):.0f} s'
          + (f', {infra_error[:200]}' if infra_error else ''))
  except KeyboardInterrupt:
    stop_reason = 'stopped by the user'
  except BaseException as error:
    stop_reason = f'crash: {error!r}'
    raise
  finally:
    segment.update(end_time=now(), stop_reason=stop_reason)
    run['end_time'] = segment['end_time']
    write_json(run_file, run)
    say(f'Run {run_name}: {stop_reason}')
  if stop_reason != 'complete':
    say('Run the same command again to continue.')
    sys.exit(1)


if __name__ == '__main__':
  main()
