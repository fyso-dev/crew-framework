# Retrieval experiment

Before changing the selector, compare the full history, the three most recent matches, and three matches ranked by the number of distinct terms, breaking ties by date added.

Measure UTF-8 bytes in the supplied context and whether every task's required identifier is present. Test an old match among recent distractors, a request for two rules, and a search with no results. Use invented data only. A missing reference invalidates the case. Coverage measures available information and by itself does not show that a model uses it.

## Results

Run `node --test context.test.mjs`. The history contains six fictitious tasks. The four queries simulate an old rule about euros, a support referral, two independent rules, and an absent topic.

| Context | Cumulative bytes | Queries with every required rule |
| --- | ---: | ---: |
| Complete JSONL history | 4244 | 3 of 3 |
| Three most recent matches | 424 | 2 of 3 |
| Three ranked by term count, then age, newest first | 431 | 3 of 3 |

The query with no matches counts toward volume. The test also counts that control as a fourth case because it requires no rule. It separately verifies that the selector returns an empty list.

The previous selector lost rule A for the query about euro invoices. The new selection recovered A for 7 additional bytes across the query set. The 89.8% saving compared with the complete history includes omitting metadata and serializing fewer records.

The test measures the data the agent receives. It does not measure billed tokens, latency, or task success. Literal matches can fail with synonyms, and a limit of three can exclude necessary rules. The permissions policy was not changed.
