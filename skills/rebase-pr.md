# Rebase a pull request

1. Verify authorization to rewrite the branch and follow [session checkout](own-checkout.md). Record the original remote head and freshly fetched base SHA.
2. Rebase onto that base. Inspect both histories for each conflict. Regenerate generated files with repository tooling. If the intended behavior is ambiguous, abort this rebase and report the decision needed.
3. Compare the old and new patch series, inspect the final diff and run the required checks. Keep the result local unless publication is authorized.
4. For an authorized rewrite, use an explicit lease against the original remote SHA. Stop on divergence. Verify the published head and follow project CI and review rules for that revision.
