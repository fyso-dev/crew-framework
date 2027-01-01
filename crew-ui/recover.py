"""Recover Crew session identities from the coordinator's tool receipts."""
import datetime as dt
import json
import os
from pathlib import Path
import re
import sys
from collections import defaultdict

root = Path(sys.argv[1]).resolve()
state = root / '.crew'
output = state / 'optimization' / 'correlation.json'
uuid = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
now = dt.datetime.now(dt.timezone.utc)
previous = json.loads(output.read_text()) if output.is_file() else {}
links = previous.get('links', {})
pending = defaultdict(list)
health = {}
projects = Path.home() / '.claude/projects'
workspace = re.sub('[^a-zA-Z0-9]', '-', str(root))

def read_init(path):
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
        return None
    if path.stat().st_uid != os.getuid():
        return None
    with path.open('rb') as stream:
        for line in stream.read(1024 * 1024).splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get('type') == 'system' and row.get('subtype') == 'init':
                session = row.get('session_id', '')
                if uuid.fullmatch(session) and row.get('cwd') == str(root):
                    return session

def recover(path):
    calls = {}
    with path.open('rb') as stream:
        header = json.loads(stream.readline())
        if header.get('payload', {}).get('cwd') != str(root):
            return
        for line in stream:
            if b'crew run' not in line and b'/tmp/etp-' not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            p = row.get('payload', {})
            call = p.get('call_id')
            if not call:
                continue
            if p.get('type') == 'custom_tool_call' and p.get('name') == 'exec':
                command = p.get('input', '')
                if 'events.jsonl' not in command or 'claude' not in command:
                    continue
                labels = re.findall(r'crew run --state-root "\$PWD" --cwd "\$PWD" ([\w.-]+)', command)
                owners = re.findall(r'CREW_SESSION=(ETP-\d+) CREW_AGENT=([\w.-]+)', command)
                if len(labels) == len(owners) == 1:
                    calls[call] = (*owners[0], labels[0], dt.datetime.fromisoformat(row['timestamp']))
            elif p.get('type') == 'custom_tool_call_output' and call in calls:
                ticket, agent, action, start = calls.pop(call)
                end = dt.datetime.fromisoformat(row['timestamp'])
                candidates = [(time,key) for time,key in pending.get((ticket,agent,action),[])
                              if start <= time <= end and (end-start).total_seconds() < 30]
                paths = set(re.findall(r'/tmp/(' + ticket.lower() + r'-[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{6})\b', str(p.get('output'))))
                if len(candidates) != 1 or len(paths) != 1:
                    continue
                directory = Path('/private/tmp') / paths.pop()
                try:
                    session = read_init(directory / 'events.jsonl')
                except OSError:
                    continue
                if session and (projects / workspace / (session + '.jsonl')).is_file():
                    links[candidates[0][1]] = session

starts = []
# The previous segment first, so records stay in the order they were written.
for segment in (state / 'history' / 'live.log.1', state / 'live.log'):
    if segment.name != 'live.log' and (segment.is_symlink() or not segment.is_file()):
        continue
    with segment.open() as log:
        for line in log:
            fields = line.rstrip().split('  ',4)
            if len(fields) != 5:
                continue
            stamp,ticket,owner,label,detail = fields
            if not re.fullmatch('ETP-[0-9]+',ticket) or not detail.startswith('START '):
                continue
            run = re.search(r'\.run-([a-f0-9]{32})$',label)
            if not run and 'model=claude' not in detail:
                continue
            key = '|'.join([stamp,ticket,owner.removeprefix('requested_by='),label])
            starts.append((ticket,key,run))
            if key not in links:
                pending[ticket,owner.removeprefix('requested_by='),label[:run.start()] if run else label].append((dt.datetime.fromisoformat(stamp),key))

# Retry incomplete receipts without repeatedly scanning unchanged historical sessions.
days = {time.date() for rows in pending.values() for time,key in rows if now-time < dt.timedelta(days=3)}
if days:
    for day in days | {day-dt.timedelta(days=1) for day in days}:
        folder = Path.home()/'.codex/sessions'/day.strftime('%Y/%m/%d')
        for path in folder.glob('rollout-*.jsonl'):
            if path.is_symlink():
                continue
            fingerprint = [path.stat().st_size,path.stat().st_mtime_ns]
            if previous.get('sources',{}).get(path.name) != fingerprint or previous.get('count') != len(starts):
                try:
                    recover(path)
                except (OSError, ValueError):
                    continue
            health[path.name] = fingerprint
for ticket,key,run in starts:
    if not run:
        continue
    path = state/'optimization/launches'/(run[1]+'.json')
    if path.is_file() and not path.is_symlink():
        try:
            record = json.loads(path.read_text())
            if record['session'] == ticket and record.get('provider') == 'claude' and uuid.fullmatch(record['conversationId']):
                links[key] = record['conversationId']
        except (KeyError,ValueError):
            continue
tmp = output.with_suffix('.'+str(os.getpid())+'.tmp')
with os.fdopen(os.open(tmp,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'w') as file:
    json.dump(dict(links=links,sources=health,count=len(starts),checkedAt=now.isoformat()),file)
tmp.replace(output)
print('Crew session receipts:',len(links))
