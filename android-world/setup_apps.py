import argparse
import sys

from absl import logging
from android_world.env import adb_utils
from android_world.env import env_launcher
from android_world.env.setup_device import setup
from android_world.utils import app_snapshot
from android_world.utils import file_utils

import run


def missing_apps(env) -> list:
  installed = setup.get_installed_packages(env)
  missing = []
  for app in setup._APPS:
    snapshot = app_snapshot._snapshot_path(app.app_name)
    package = snapshot.rsplit('/', 1)[-1]
    has_snapshot = file_utils.check_directory_exists(snapshot, env.controller)
    if package not in installed or not has_snapshot:
      missing.append(app)
  return missing


class SetupIncomplete(Exception):
  pass


def set_up(app, env, last_attempt: bool) -> None:
  setup.maybe_install_app(app, env)
  try:
    app.setup(env)
  except ValueError as error:
    if not last_attempt:
      raise
    app_snapshot.save_snapshot(app.app_name, env.controller)
    raise SetupIncomplete(str(error)) from error
  app_snapshot.save_snapshot(app.app_name, env.controller)


def main() -> None:
  parser = argparse.ArgumentParser(description='Set up the AndroidWorld apps that are not ready.')
  parser.add_argument('--check', action='store_true', help='Do not change the device.')
  parser.add_argument('--redo', default='', help='Comma-separated apps to set up again.')
  args = parser.parse_args()
  logging.set_verbosity(logging.WARNING)
  lock = run.lock_emulator()

  env = env_launcher.load_and_setup_env(
      console_port=run.CONSOLE_PORT, grpc_port=run.GRPC_PORT,
      adb_path=str(run.find_sdk() / 'platform-tools/adb'))
  adb_utils.set_root_if_needed(env.controller)
  redo = [name.strip() for name in args.redo.split(',') if name.strip()]
  missing = missing_apps(env)
  missing += [setup.get_app_mapping(name) for name in redo]
  if not missing:
    print('AndroidWorld apps: ready.')
    return
  print('AndroidWorld apps to set up: ' + ', '.join(a.app_name for a in missing))
  if args.check:
    sys.exit(1)
  failed, incomplete = [], []
  adb_utils.press_home_button(env.controller)
  for number, app in enumerate(missing, 1):
    print(f'[{number}/{len(missing)}] {app.app_name}', flush=True)
    for attempt in (1, 2, 3):
      try:
        set_up(app, env, last_attempt=attempt == 3)
        break
      except SetupIncomplete as error:
        incomplete.append(f'{app.app_name} ({error})')
      except Exception as error:
        print(f'  attempt {attempt} failed: {error!r}'[:400], flush=True)
    else:
      if not any(i.startswith(app.app_name) for i in incomplete):
        failed.append(app.app_name)
  if incomplete:
    print('WARNING: these apps can still show a first-start screen: '
          + '; '.join(incomplete))
  failed += [a.app_name for a in missing_apps(env) if a.app_name not in failed]
  if failed:
    sys.exit('App setup failed for: ' + ', '.join(failed) + '. Run setup.sh again.')
  print('AndroidWorld apps: ready.')


if __name__ == '__main__':
  main()
