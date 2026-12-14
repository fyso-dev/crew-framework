# Retrieval measurements

Run `node crew.mjs run context-check node --test tests/context.test.mjs`. Six synthetic regression records describe framework tasks. The test queries session privacy, history migration, ranking with migration, and an absent term.

| Context | UTF-8 bytes across four queries | Positive queries with all required IDs |
| --- | ---: | ---: |
| Full history | 4316 | 3 of 3 |
| Three recent matches | 373 | 2 of 3 |
| Three matches ranked by distinct terms, newest first on ties | 383 | 3 of 3 |

The fourth query needs no IDs. The test counts it toward coverage and verifies an empty result separately. Ranking recovered the older privacy rule. This measures information available to the agent. It does not measure tokens, billing, latency or task success.
