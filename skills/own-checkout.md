# Prepare a session checkout

1. Confirm the repository, assigned session, allowed checkout location and expected commit. For a PR read the head repository, ref and SHA from the provider.
2. Inspect existing worktrees and local changes. Reuse a checkout only when it belongs to this task and its contents match the intended starting point.
3. When authorized, fetch the exact ref from the verified remote. Compare its object ID to the recorded SHA. For read-only review use a detached worktree at that commit. For development use the assigned branch.
4. Check the checkout path and HEAD before running commands. Keep Crew state rooted in the original project. Include the path and SHA in the handoff. Preserve unresolved changes and evidence for recovery.
