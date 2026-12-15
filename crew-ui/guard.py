"""Gate tracked delivery and CI attempts and record command-free outcomes."""
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import time
import uuid

root, ticket, label, operation, cwd, remote, git_options, *command = sys.argv[1:]
valid_label = r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}'
if (not re.fullmatch(r'ETP-[0-9]+', ticket) or not re.fullmatch(valid_label, label)
        or operation not in ('publish', 'ci')):
    sys.exit('Invalid ticket, label or operation')


def git(directory, *args, options=()):
    result = subprocess.run(['git', *options, *args], cwd=directory,
                            capture_output=True, text=True, check=False)
    return result.stdout.rstrip('\n') if result.returncode == 0 else ''


def common_dir(directory, options=()):
    path = git(directory, 'rev-parse', '--path-format=absolute', '--git-common-dir',
               options=options)
    return str(pathlib.Path(path).resolve(strict=True)) if path else None


def remote_id(value):
    value = re.sub(r'^(?:https?://|ssh://(?:git@)?|git@)', '', value)
    value = re.sub(r'^(\w[\w.-]*):', r'\1/', value)
    match = re.fullmatch(r'(?:(?P<host>[\w.-]+)/)?(?P<repo>[\w.-]+/[\w.-]+?)(?:\.git)?(?:/pull/[0-9]+)?/?', value)
    if match:
        return (match['host'] or 'github.com').lower() + '/' + match['repo'].lower()
    return None


def repository():
    local = common_dir(cwd, json.loads(git_options))
    if not remote:
        return 'git:' + local if local else None
    target = remote_id(remote)
    if not target:
        return None
    if local and remote_id(git(cwd, 'remote', 'get-url', 'origin')) == target:
        return 'git:' + local

    # The CI shortcut runs at the workspace root and supplies --repo. Resolve
    # it to a ticket checkout when the local origin uniquely identifies one.
    task = pathlib.Path(root) / 'worktrees' / ticket
    matches = set()
    if task.is_dir():
        for path in [task, *task.iterdir()]:
            if path.is_dir() and remote_id(git(path, 'remote', 'get-url', 'origin')) == target:
                identity = common_dir(path)
                if identity:
                    matches.add(identity)
    if len(matches) == 1:
        return 'git:' + matches.pop()
    if matches:
        sys.exit('Crew: multiple checkouts match the CI repository. Run the watcher from the intended checkout.')
    return 'remote:' + target


def append(path, message):
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY |
                 os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise OSError('Expected regular file')
        payload = message.encode()
        if os.write(fd, payload) != len(payload):
            raise OSError('Incomplete evidence write')
    finally:
        os.close(fd)


identity = repository()
if not identity:
    sys.exit('Crew: cannot identify the repository for this operation.')
repo = hashlib.sha256(identity.encode()).hexdigest()
key = f'{ticket}-{operation}-{repo}'
state = pathlib.Path(root) / '.crew'
locks = state / 'optimization' / 'locks'
for directory in (state, locks.parent, locks):
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or not directory.is_dir():
        sys.exit('Invalid lock directory')

run = uuid.uuid4().hex


def record(event, **result):
    try:
        append(locks.parent / 'delivery-events.jsonl', json.dumps(dict(
            version=1, run=run, ticket=ticket, repo=repo, operation=operation,
            event=event, time=int(time.time() * 1000), **result
        ), separators=(',', ':')) + '\n')
    except OSError:
        print('Crew: could not record delivery evidence.', file=sys.stderr)


fd = os.open(locks / key, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
if not stat.S_ISREG(os.fstat(fd).st_mode):
    sys.exit('Invalid lock file')
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    record('blocked')
    now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    actor = os.environ.get('CREW_AGENT', 'workflow')
    if not re.fullmatch(valid_label, actor):
        actor = 'workflow'
    try:
        append(state / 'live.log', f'{now}  {ticket}  requested_by={actor}  {label}  BLOCKED duplicate\n')
    except OSError:
        print('Crew: could not record the block in Seguimiento.', file=sys.stderr)
    print(f'Crew: {ticket} {operation} is running for this repository. Follow it in Seguimiento before retrying.',
          file=sys.stderr)
    sys.exit(75)

started = time.monotonic()
record('start')
code = 1
try:
    # The child retains the lock while it runs, even if the guard is interrupted.
    code = subprocess.call(command, pass_fds=(fd,))
    if code < 0:
        code = 128 - code
except OSError:
    print('Crew: unable to launch the guarded command.', file=sys.stderr)
finally:
    record('end', exit=code, duration=int((time.monotonic() - started) * 1000))
    os.close(fd)
sys.exit(code)
