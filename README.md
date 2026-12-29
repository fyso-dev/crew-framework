# Crew Framework

This distribution provides the `crew` command for [Crew Factory](https://github.com/fyso-dev/crew-factory). Factory runs each task in the target Git project and owns its worktree, approvals, verification and execution history. Framework and Factory are separate repositories.

## Install

Use Node.js 22 or later and an existing trusted Crew Factory checkout.

```sh
npm pack
npm install --global ./fyso-dev-crew-framework-0.6.0.tgz
export CREW_FACTORY_CHECKOUT=/absolute/path/to/crew-factory
```

From the Git project where the task should run:

```sh
crew --help
crew run task.json
crew status
```

Use a trusted Factory task manifest. Factory supplies the command help, supported task format, plan approvals and queue commands. From this source checkout, `node /absolute/path/to/crew-framework/factory.mjs` runs the same entry point.

## Dagu

A separate Dagu installation can call `crew` from a step with the target project as its working directory and `CREW_FACTORY_CHECKOUT` set in the step environment. Factory owns the task's approval and verification. A successful start may leave the plan awaiting approval, so use Factory's run status before advancing a dependent step.

The npm package ships only the Factory entry point and bridge. The previous Framework dashboard, scheduler, MCP server and command runner are source maintenance tools and are excluded from the package.
