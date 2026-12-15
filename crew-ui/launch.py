"""Bind a Crew execution to a provider session without storing arguments."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid
import time

root, ticket, index, guarded_operation, cli, *original = sys.argv[1:]
options = original[:int(index)]
label, program, *args = original[int(index):]
if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}', label):
    sys.exit('Invalid action label')
provider = Path(program).name
run = uuid.uuid4().hex
folder = Path(root) / '.crew/optimization/launches'
folder.mkdir(mode=0o700, parents=True, exist_ok=True)
if any(path.is_symlink() for path in (folder, folder.parent, folder.parent.parent)):
    sys.exit('Invalid launch directory')

# Only trusted, reversible suggestions may be added. Never load prompt text from metrics.
hints = {
    'overlap': 'Check ownership and existing progress before starting duplicate work. Reuse verified results.',
    'retry': 'Before retrying, identify the changed input or resolved blocker. Reproduce the failing check first.',
    'interrupted': 'Before long operations, record a short checkpoint in the existing task log with verified progress and the next step.',
    'slow': 'Use a local process for mechanical waits and return to the agent on completion. Preserve all verification gates.',
    'failed': 'Check prerequisites first. Isolate the first failure before repeating the full operation.',
}
experiment = None

def bind(session):
    if not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', session):
        return
    tmp = folder / (run + '.tmp')
    with os.fdopen(os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as file:
        json.dump(dict(session=ticket, action=label, provider=provider, conversationId=session, experiment=experiment), file)
    tmp.replace(folder / (run + '.json'))

def option(name):
    for index, arg in enumerate(args):
        if arg == '--':
            break
        if arg == name:
            return args[index+1] if index+1 < len(args) else ''
        if arg.startswith(name+'='):
            return arg[len(name)+1:]
    return None

tag = label[:43] + '.run-' + run
command = [cli, 'run', *options, tag, program]
if provider == 'claude':
    session = option('--session-id')
    if session is None and option('--fork-session') is None:
        for flag in ('--resume', '-r', '--continue', '-c'):
            if option(flag) is not None:
                session = option(flag) if flag in ('--resume','-r') else ''
                break
    if session is None and option('--no-session-persistence') is None:
        key = '/'.join(os.environ.get(k,'') for k in ('CREW_AGENT','CREW_MODEL','CREW_OPERATION'))
        if ('--print' in args or '-p' in args) and not any(x.startswith('--append-system-prompt') for x in args):
            try:
                plans = json.loads((folder.parent/'improvements.json').read_text())
                plan = next((item for item in plans if item['key'] == key and item['status'] == 'trial'),None)
                if (plan and plan['kind'] in hints and time.time()*1000-plan['created'] < 30*86400000
                        and not (guarded_operation and plan['kind'] == 'overlap')):
                    experiment = plan['id']
                    args = ['--append-system-prompt', hints[plan['kind']], *args]
            except (OSError, ValueError, TypeError, KeyError):
                pass
        session = str(uuid.uuid4())
        args = ['--session-id', session, *args]
    if session and option('--no-session-persistence') is None:
        bind(session)
    os.execv(cli, command + args)

# Preserve the existing JSONL contract. Codex assigns the thread id itself.
with subprocess.Popen(command + args, stdout=subprocess.PIPE) as process:
    for line in process.stdout:
        if b'thread.started' in line:
            try:
                event = json.loads(line)
                if event.get('type') == 'thread.started':
                    bind(event['thread_id'])
            except (ValueError, KeyError, TypeError):
                pass
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    sys.exit(process.wait())
