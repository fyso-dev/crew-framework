- With `task.pullRequest.commitHooks: true`, a correction published to an existing pull request is made with `git commit`,
  so the repository's pre-commit and commit-msg hooks run. They run on a private temporary repository, so what a hook
  writes with git does not reach yours. See [existing pull requests](factory/README.md#validar-un-pr-existente).
- With `task.pullRequest.prePush: "ci"`, that publication does not run the repository's pre-push hook, delegating it to
  the pull request's CI, and the result says so. Without it, a pre-push cut off by the 30 second limit of the push is
  now stopped with its processes and the reason names the option.
