- `crew insights` reports for each stage how many attempts ran without a model and its tokens per ticket, so a
  stage moved to `"engine":"local"` can be compared before and after. See
  [insights](docs/insights.md#metrics).
- A plan stage with an engine is now refused with its own message instead of a generic one.
