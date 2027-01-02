# Documentation

[Portable project profiles](project-profile.md) transfer reviewed project declarations between installations without importing local execution authority.

[Operator chat](operator-chat.md#global-operator) explains how Global delegates to a task operator, checks the answer and guides the user to the right conversation.

The [Steward audit](audit.md) shows configuration verdicts, project criteria, planned reviews and live and archived flow counts in **Estado**. Independent receipts and historical measurements per accepted product have separate requirements.

The [autopilot](autopilot.md) takes one board task at a time to a pull request that is ready, merges it where you allow it, and asks for a person when it cannot.

[Human actions](human-actions.md) explains agent proposals, owner decisions and verification of outcomes. [Authorizations](authorizations.md) covers the owner authorization a flow can require before a stage, and the command for its rows. [Hosted mode](hosted.md) covers serving the dashboard behind a login proxy.

[Self-management and learning](self-management.md) traces decisions from planning to review, recovery and lesson retirement. It includes setup instructions and a reproducible comparison of five reuse policies.

[Session observation](sessions.md) explains live and private trace logs. [Retrieval measurements](context.md) records the lesson recall comparison. The [release validation skill](../skills/validate-release.md) covers package boundaries and isolated upgrades; [distribution.test.mjs](../tests/distribution.test.mjs) exercises those workflows. See [version boundaries](../README.md#version-boundaries) and [index.yaml](index.yaml) for review status. [Launch adapters](launch-adapters.md) documents generic project sessions and the trusted adapter contract.

[Factory configuration](factory-configuration.md) explains the dashboard, editable templates and read-only policy boundaries. [GitHub webhook](webhooks.md) explains the signed loopback receiver, optional native inbox mapping and recovery.

[Markdown memory](markdown-memory.md) covers the optional QMD search and retention workflow.

## Board operations

- [Monitor a board](board-operations.md) to inspect goal progress, evidence and pending decisions.
- [GitHub data source](board-source.md) describes the fields, issue links and change detection.
- [Scheduled tasks](scheduled-tasks.md) covers single runs, recurring checks, cancellation and recovery.
- [Board PM template](../templates/board-pm.md) gives a project role a read-only reporting contract.
- [Pull request feed](pr-feed.md) validates, one at a time, the open pull requests of your board cards.

[MCP for outside agents](mcp-client.md) describes `crew mcp`, which lets an agent that Crew did not launch read flow status and start a saved flow.

[Imported roles](roles.md) describes `crew roles import`, which keeps generated role files in step with an external list.

[Good practices](good-practices.md) collects what to do about tests, red checks, stages and pull requests when agents develop, in any project.

[How Crew builds itself](how-crew-builds-itself.md) tells how this repository is developed with Crew: the loop, measured results, failures, and what people still do.

[Implementing a flow](implementing-flows.md) is the step-by-step guide for an agent that adds a flow to a project or makes the plan visible there. [Task flows](flows.md) describes the operator contract, including how a person [stops and relaunches a flow](flows.md#stopping-and-relaunching-a-flow). [Dagu](dagu.md) covers workflow orchestration, recovery and using an [external service](dagu.md#external-dagu).

[Usage insights](insights.md) defines the deterministic metrics, rules file and `crew insights --ticket` fact sheet that feed token-saver and continuous improvement.

[Delivery inspection](delivery.md) explains per-PR status and evidence. [Repository preview](launch-adapters.md#repository-preparation-preview) covers local readiness before preparing a checkout.

## Reference

- [Environment variables](environment.md) lists what Crew reads from the environment, with defaults and which ones not to set.
- [Work in progress](wip.md) describes `crew wip`, which keeps unfinished work visible for each project.
- [GitHub Projects](github-project.md) covers the board cache and cleanup tools.
- [Task status and roles](task-status.md) describes the local workflow states, roles and checkpoints.
- [Learning validation](learning-validation.md) records the comparison of lesson reuse.
