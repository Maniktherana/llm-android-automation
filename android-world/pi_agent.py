import dataclasses
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import tempfile
import time

from android_world.agents import base_agent
from android_world.env import json_action
import psutil

PROMPT = """\
You control an Android device with the droidpilot tools. Complete the task below \
on the device.

Device serial: {serial} (already selected)
Device clock now: {device_date}

Task:
{goal}

Rules:
- Work only through the device user interface, with the droidpilot tools.
- Do not use adb, sqlite, content providers, broadcasts, or direct reads or \
writes of app files or databases.
- Do not change the device clock. Do not reboot the device. Do not install or \
remove apps.
- Do not ask for help. No person can reply.
- Before you finish, look at the device again and make sure that the task is \
complete.

End your last message with exactly one of these lines:
RESULT: done
RESULT: failed
ANSWER: <answer>

Use ANSWER when the task asks a question. Give only the answer, in the format \
that the task asks for. Use RESULT for all other tasks.
"""

_FORWARDER_PACKAGE = 'com.google.androidenv.accessibilityforwarder'
_MARKER = re.compile(r'^[\s*`_>]*(RESULT|ANSWER)[*_`]*\s*:[*_`]*[ \t]*(.*)$', re.I)


@dataclasses.dataclass(frozen=True)
class PiConfig:
  launch_script: pathlib.Path
  adb: str
  provider: str
  model: str
  thinking: str
  time_limit_sec: int
  serial: str


def parse_reply(text: str) -> tuple[str, str]:
  status, answer, answer_open = 'no_result', '', False
  for line in text.strip().splitlines():
    match = _MARKER.match(line)
    if not match:
      if answer_open:
        answer += '\n' + line
      continue
    value = match[2].strip()
    if match[1].upper() == 'ANSWER':
      status, answer, answer_open = 'answer', value, True
    else:
      answer_open = False
      word = re.sub(r'[^a-z]', '', value.lower())
      if word == 'failed':
        status = 'failed'
      elif word == 'done' and status != 'answer':
        status = 'done'
  answer = answer.strip().strip('`').strip()
  answer = re.sub(r'\*\*$', '', answer).strip()
  if status == 'answer' and not answer:
    status = 'no_result'
  return status, answer if status == 'answer' else ''


def read_session(session_dir: pathlib.Path) -> dict:
  usage = {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0}
  out = {'reply': '', 'tool_calls': 0, 'model_calls': 0, 'cost_usd': 0.0,
         'tokens': usage, 'provider_error': None, 'models': []}
  for path in sorted(session_dir.rglob('*.jsonl')):
    for line in path.read_text(errors='replace').splitlines():
      try:
        message = json.loads(line).get('message') or {}
      except json.JSONDecodeError:
        continue
      if message.get('role') != 'assistant':
        continue
      out['model_calls'] += 1
      if message.get('model') not in out['models']:
        out['models'].append(message.get('model'))
      content = message.get('content') or []
      out['reply'] = '\n'.join(
          c.get('text', '') for c in content if c.get('type') == 'text')
      out['tool_calls'] += sum(c.get('type') == 'toolCall' for c in content)
      for key in usage:
        usage[key] += (message.get('usage') or {}).get(key) or 0
      cost = (message.get('usage') or {}).get('cost') or {}
      out['cost_usd'] += cost.get('total') or 0
      failed = message.get('stopReason') == 'error'
      out['provider_error'] = (
          str(message.get('errorMessage') or 'unknown')[:500] if failed else None)
  usage['total'] = sum(usage.values())
  return out


def _stop_tree(process: subprocess.Popen, children: list[psutil.Process]):
  for sig, wait in ((signal.SIGTERM, 5), (signal.SIGKILL, 5)):
    try:
      os.killpg(process.pid, sig)
    except (ProcessLookupError, PermissionError):
      pass
    for child in children:
      try:
        child.send_signal(sig)
      except psutil.NoSuchProcess:
        pass
    psutil.wait_procs(children, timeout=wait)
    try:
      process.wait(timeout=wait)
    except subprocess.TimeoutExpired:
      pass


def _run_limited(command, cwd, env, stdout, stderr, limit) -> tuple[int | None, bool]:
  process = subprocess.Popen(
      command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stdout,
      stderr=stderr, start_new_session=True)
  deadline = time.monotonic() + limit
  seen: dict[int, psutil.Process] = {}
  timed_out = False
  try:
    while process.poll() is None:
      try:
        for child in psutil.Process(process.pid).children(recursive=True):
          seen[child.pid] = child
      except psutil.NoSuchProcess:
        pass
      if time.monotonic() >= deadline:
        timed_out = True
        break
      time.sleep(0.5)
    code = process.poll()
  finally:
    keep = []
    for child in seen.values():
      try:
        if child.is_running() and 'fork-server' not in child.cmdline():
          keep.append(child)
      except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass
    _stop_tree(process, keep)
  return code, timed_out


class PiAgent(base_agent.EnvironmentInteractingAgent):
  def __init__(self, env, config: PiConfig, name: str = 'pi_droidpilot'):
    super().__init__(env, name=name)
    self._config = config
    self.task_dir: pathlib.Path | None = None
    self.last_record: dict | None = None

  def _shell(self, command: str) -> str:
    result = subprocess.run(
        [self._config.adb, '-s', self._config.serial, 'shell', command],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=True)
    return result.stdout.decode().strip()

  def _device_state(self) -> dict:
    return {
        'clock_offset': int(self._shell('date +%s')) - time.time(),
        'uptime': float(self._shell('cat /proc/uptime').split()[0]),
        'packages': sorted(self._shell('pm list packages').split())}

  def _stop_forwarder(self) -> None:
    self._shell('settings put secure enabled_accessibility_services ""')
    self._shell(f'am force-stop {_FORWARDER_PACKAGE}')

  def _start_forwarder(self) -> bool:
    wrapper = self.env.controller.env
    receiver = f'-n {_FORWARDER_PACKAGE}/{_FORWARDER_PACKAGE}.FlagsBroadcastReceiver'
    action = 'accessibility_forwarder.intent.action'
    self._shell('settings put secure enabled_accessibility_services '
                f'{_FORWARDER_PACKAGE}/{_FORWARDER_PACKAGE}.AccessibilityForwarder')
    time.sleep(2)
    self._shell(f'am broadcast -a {action}.SET_GRPC --ei port {wrapper.get_port()} {receiver}')
    self._shell(f'am broadcast -a {action}.ENABLE_ACCESSIBILITY_TREE_LOGS {receiver}')
    wrapper._servicer.pause_and_clear()
    wrapper._servicer.resume()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
      if wrapper.accumulate_new_extras().get('accessibility_tree') is not None:
        for _ in range(3):
          time.sleep(1)
          self.env.get_state()
        return True
      time.sleep(0.5)
    return False

  def step(self, goal: str) -> base_agent.AgentInteractionResult:
    config, task_dir = self._config, self.task_dir
    assert task_dir is not None, 'run.py must set task_dir'
    self.last_record = None
    prompt = PROMPT.format(
        serial=config.serial, device_date=self._shell('date'), goal=goal)
    (task_dir / 'prompt.txt').write_text(prompt)
    before = self._device_state()
    self._stop_forwarder()

    work = pathlib.Path(tempfile.mkdtemp(prefix='droidpilot-task-')).resolve()
    trace = work / 'trace'
    sessions = task_dir / 'session'
    command = ['bash', str(config.launch_script), '--print', '--offline',
               '--session-dir', str(sessions), '--', prompt]
    env = os.environ | {
        'DROIDPILOT_PROVIDER': config.provider, 'DROIDPILOT_MODEL': config.model,
        'DROIDPILOT_THINKING': config.thinking, 'DROIDPILOT_SERIAL': config.serial,
        'DROIDPILOT_TRACE_DIR': str(trace), 'PWD': str(work), 'NO_COLOR': '1'}

    start = time.time()
    try:
      with open(task_dir / 'pi.stdout.txt', 'wb') as out, open(
          task_dir / 'pi.stderr.txt', 'wb') as err:
        code, timed_out = _run_limited(
            command, work, env, out, err, config.time_limit_sec)
    finally:
      seconds = time.time() - start
      if trace.exists():
        shutil.copytree(trace, task_dir / 'trace')
      shutil.rmtree(work, ignore_errors=True)
      forwarder_ready = self._start_forwarder()

    session = read_session(sessions)
    status, answer = parse_reply(session['reply'])
    infra_error = None
    if timed_out:
      status, answer = 'timeout', ''
    elif session['provider_error']:
      infra_error = 'model provider: ' + session['provider_error']
    elif code != 0:
      message = (task_dir / 'pi.stderr.txt').read_text(errors='replace').strip()
      infra_error = f'pi exit code {code}: {message[-200:]}'
    elif not session['model_calls']:
      infra_error = 'pi made no model call'
    if infra_error:
      status, answer = 'infra_error', ''
    after = self._device_state()
    self.last_record = {
        'status': status, 'answer': answer, 'pi_seconds': round(seconds, 1),
        'pi_exit_code': code, 'infra_error': infra_error,
        'forwarder_ready': forwarder_ready,
        'clock_shift_sec': round(after['clock_offset'] - before['clock_offset']),
        'rebooted': after['uptime'] < before['uptime'],
        'packages_changed': sorted(set(after['packages']) ^ set(before['packages'])),
        'droidpilot_calls': sum(
            len([l for l in p.read_text(errors='replace').splitlines() if l.strip()])
            for p in (task_dir / 'trace').rglob('*.jsonl')),
        **session}
    if status == 'answer':
      self.env.execute_action(
          json_action.JSONAction(action_type=json_action.ANSWER, text=answer))
    done = status in ('done', 'failed', 'answer')
    return base_agent.AgentInteractionResult(done, dict(self.last_record))
