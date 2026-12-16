# Validate before merge

1. Read current PR head, target branch and base SHA. Confirm the required merge method, owner approvals and readiness conditions.
2. Inspect review bodies, conversations and stage handoffs for the current revision. Check for later objections, unresolved threads and unperformed manual checks. Apply only documented exceptions with evidence of their scope.
3. Verify mergeability and each required check on the expected commit. Report missing evidence or pending checks with the next responsible role.
4. Recheck both refs before any separately authorized merge. Restart validation if they moved. Record the resulting merge SHA and actual target branch.
