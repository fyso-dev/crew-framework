import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const networkTimeout = 30_000

export function networkEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'false',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes',
    GIT_SSH_VARIANT: 'ssh',
    SSH_ASKPASS_REQUIRE: 'never',
  }
}

function command(cwd, program, args, options, error) {
  try {
    return execFileSync(program, args, {
      cwd, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', ...options,
    }).trimEnd()
  } catch (cause) {
    // Only the fact of a timeout is kept: the output of the command can hold secrets.
    throw Object.assign(new Error(error), { timedOut: cause.code === 'ETIMEDOUT' })
  }
}

export function git(cwd, args, options) {
  return command(cwd, 'git', ['--no-replace-objects', ...args], options,
    'Git operation failed: ' + args[0])
}

function githubOrigin(url, repository) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)$/i.exec(url)
  const path = match?.[1]?.toLowerCase()
  const name = repository.toLowerCase()
  return path === name || path === name + '.git'
}

export function pushOrigin(root, repository) {
  const urls = git(root, ['remote', 'get-url', '--push', '--all', 'origin']).split('\n')
  const [origin] = urls
  if (urls.length !== 1 || !githubOrigin(origin, repository) ||
      git(root, ['ls-remote', '--get-url', origin]) !== origin) {
    throw new Error('Origin push destination does not match the GitHub repository')
  }
  return origin
}

export function remoteRefs(root, { repository, base, branch }, parent, sha, previous) {
  const origin = pushOrigin(root, repository)
  const baseRef = 'refs/heads/' + base
  const headRef = 'refs/heads/' + branch
  const refs = new Map(git(root, ['ls-remote', '--refs', '--', origin, baseRef, headRef],
    { timeout: networkTimeout, env: networkEnv() })
    .split('\n').filter(Boolean).map(line => line.split('\t').reverse()))
  if (refs.get(baseRef) !== parent) throw new Error('Remote base differs from the pinned parent')
  const head = refs.get(headRef)
  if (head !== undefined && head !== sha && head !== previous) throw new Error('Unexpected remote head')
  return head
}

export class PushHookError extends Error {}
export class PushHookTimeout extends PushHookError {}

// The time limit signals git alone, so what its pre-push started is still running.
function stopHook(pid, wrapper) {
  try {
    const rows = execFileSync('/bin/ps', ['-ww', '-ax', '-o', 'pid=,ppid=,command='],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })
      .split('\n').map(row => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row)?.slice(1)).filter(Boolean)
    // The process has to still be the hook that Crew wrote.
    if (!rows.some(([id, , line]) => Number(id) === pid && line.includes(wrapper))) return
    const tree = [pid]
    for (const parent of tree) for (const [id, ppid] of rows) if (Number(ppid) === parent) tree.push(Number(id))
    for (const id of tree) {
      try {
        process.kill(id, 'SIGKILL')
      } catch {
        // It already ended.
      }
    }
  } catch {
    // Without the process table nothing is safe to stop.
  }
}

// With a null parent the base is not pinned: an existing pull request is published
// while other work moves its base. The expected old head is enforced either way.
// delegated: the policy leaves the gate of the pre-push of the repository to CI. The
// checks of Crew, which run in the same hook, stay.
export function pushCandidate(root, { base, branch, repository }, parent, sha, verifyCandidate, previous,
  { delegated = false } = {}) {
  const origin = pushOrigin(root, repository)
  const originalHook = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'])
  const gitContext = ['PATH', ...git(root, ['rev-parse', '--local-env-vars']).split('\n')]
    .map(key => [key, process.env[key] ?? null])
  const directory = mkdtempSync(join(tmpdir(), 'crew-push-'))
  try {
    const verifier = join(directory, 'verify.mjs')
    writeFileSync(verifier, `
// Restore the operator's Git context before inspecting either worktree.
for (const [key, value] of JSON.parse(process.env.CREW_PUSH_GIT_CONTEXT)) {
  if (value === null) delete process.env[key]
  else process.env[key] = value
}
${verifyCandidate}
`, { mode: 0o600 })
    // Git supplies the advertised old SHA to pre-push.
    writeFileSync(join(directory, 'pre-push'), `#!/bin/sh
[ "$2" = "$CREW_PUSH_ORIGIN" ] || exit 1
cat > "$CREW_PUSH_INPUT" || exit 1
while read -r local_ref local_sha remote_ref remote_sha; do
  [ "$local_sha" = "$CREW_PUSH_SHA" ] &&
    [ "$remote_ref" = "$CREW_PUSH_REF" ] || exit 1
  [ "$remote_sha" = "$CREW_PUSH_OLD_SHA" ] || exit 1
done < "$CREW_PUSH_INPUT"
if [ -x "$CREW_PUSH_HOOK" ]; then
  echo $$ > "$CREW_PUSH_HOOK_RUNNING" || exit 1
  (
    if [ "\${CREW_GIT_CONFIG_PARAMETERS+x}" ]; then
      export GIT_CONFIG_PARAMETERS="$CREW_GIT_CONFIG_PARAMETERS"
    else
      unset GIT_CONFIG_PARAMETERS
    fi
    "$CREW_PUSH_HOOK" "$@" < "$CREW_PUSH_INPUT"
  ) || { : > "$CREW_PUSH_REJECTED"; exit 1; }
  rm "$CREW_PUSH_HOOK_RUNNING" || exit 1
fi
verify_candidate() {
  : > "$CREW_PUSH_VERIFICATION_FAILED" || exit 1
  "$CREW_PUSH_NODE" "$CREW_PUSH_VERIFIER" || exit 1
  rm "$CREW_PUSH_VERIFICATION_FAILED" || exit 1
}
verify_base() {
  [ -n "$CREW_PUSH_BASE_REF" ] || return 0
  : > "$CREW_PUSH_VERIFICATION_FAILED.base" || exit 1
  advertised=$(git --no-replace-objects ls-remote --refs -- "$1" "$CREW_PUSH_BASE_REF") || exit 1
  [ "$advertised" = "$(printf '%s\t%s' "$CREW_PUSH_PARENT" "$CREW_PUSH_BASE_REF")" ] || exit 1
  rm "$CREW_PUSH_VERIFICATION_FAILED.base" || exit 1
}
# Verify the candidate after the configured hook returns successfully.
verify_candidate
# pre-push runs after receive-pack advertises refs. Check the base again
# before returning permission to send the update.
verify_base "$2"
# The worktree may have changed while waiting for the remote.
verify_candidate
# The base may have changed during the second candidate capture.
verify_base "$2"
`, { mode: 0o700 })
    const ref = 'refs/heads/' + branch
    const rejected = join(directory, 'rejected')
    const running = join(directory, 'hook-running')
    const verificationFailed = join(directory, 'verification-failed')
    try {
      git(root, ['-c', 'core.hooksPath=' + directory,
        'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--signed=false',
        origin, sha + ':' + ref], {
        timeout: networkTimeout,
        env: { ...networkEnv(),
          CREW_PUSH_SHA: sha, CREW_PUSH_OLD_SHA: previous ?? '0'.repeat(sha.length), CREW_PUSH_REF: ref, CREW_PUSH_ORIGIN: origin,
          CREW_PUSH_BASE_REF: parent === null ? '' : 'refs/heads/' + base, CREW_PUSH_PARENT: parent ?? '',
          CREW_PUSH_INPUT: join(directory, 'input'), CREW_PUSH_HOOK: delegated ? '' : originalHook,
          CREW_PUSH_HOOK_RUNNING: running,
          CREW_PUSH_REJECTED: rejected, CREW_GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
          CREW_PUSH_NODE: process.execPath, CREW_PUSH_VERIFIER: verifier,
          CREW_PUSH_GIT_CONTEXT: JSON.stringify(gitContext),
          CREW_PUSH_VERIFICATION_FAILED: verificationFailed,
        },
      })
    } catch (error) {
      if (existsSync(rejected)) throw new PushHookError('Configured pre-push hook rejected delivery')
      if (existsSync(verificationFailed)) throw new PushHookError('El candidato aprobado no pasó la verificación previa al envío')
      if (existsSync(verificationFailed + '.base')) throw new PushHookError('La base remota no coincide con el commit padre fijado o no se pudo verificar')
      if (error.timedOut && existsSync(running)) {
        stopHook(Number(readFileSync(running, 'utf8')), join(directory, 'pre-push'))
        throw new PushHookTimeout('El pre-push local no terminó dentro de los ' + networkTimeout / 1000 +
          ' segundos que tiene el envío, así que no se envió nada.')
      }
      throw error
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function api(root, args) {
  const output = command(root, 'gh', ['api', '--hostname', 'github.com', ...args],
    { timeout: networkTimeout, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, 'GitHub PR request failed')
  try {
    return JSON.parse(output)
  } catch {
    throw new Error('Invalid GitHub PR response')
  }
}

function verifiedPR(pr, { repository, base, branch }, sha) {
  const matchesRepo = repo => repo?.full_name?.toLowerCase() === repository.toLowerCase()
  const { number, html_url: url } = pr ?? {}
  if (!Number.isSafeInteger(number) || number < 1 || typeof url !== 'string' ||
      url.toLowerCase() !== 'https://github.com/' + repository.toLowerCase() + '/pull/' + number ||
      pr.base?.ref !== base || !matchesRepo(pr.base.repo) ||
      pr.head?.ref !== branch || !matchesRepo(pr.head.repo) || pr.head.sha !== sha) {
    throw new Error('GitHub PR does not match the delivery candidate')
  }
  return { url, number, sha, branch, base, repository }
}

export function verifyRepository(root, repository) {
  const repo = api(root, ['--method', 'GET', 'repos/' + repository])
  if (typeof repo?.full_name !== 'string' || repo.full_name.toLowerCase() !== repository.toLowerCase()) {
    throw new Error('GitHub repository does not match the delivery target')
  }
}

export function findPR(root, target, sha) {
  const { repository, base, branch } = target
  const pages = api(root, ['--method', 'GET', '--paginate', '--slurp', 'repos/' + repository + '/pulls',
    '-f', 'state=all', '-f', 'head=' + repository.split('/')[0] + ':' + branch, '-f', 'base=' + base])
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new Error('Invalid GitHub PR list')
  }
  const prs = pages.flat()
  if (prs.length > 1) throw new Error('Multiple GitHub PRs match this head and base')
  return prs.length ? verifiedPR(prs[0], target, sha) : null
}

export function createPR(root, target, sha, body) {
  const { repository, base, branch, title } = target
  let pr
  try {
    pr = api(root, ['--method', 'POST', 'repos/' + repository + '/pulls',
      '-f', 'title=' + title, '-f', 'head=' + branch, '-f', 'base=' + base, '-f', 'body=' + body])
  } catch (error) {
    const existing = findPR(root, target, sha)
    if (existing) return existing
    throw error
  }
  return verifiedPR(pr, target, sha)
}
