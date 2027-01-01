- With `flowPolicy.baseSync`, Crew checks base drift when the writing stage ends and runs it again before review if the
  base changed the same files. Stage results record `baseSha`, `headSha` and drift, and `crew insights` counts the
  re-runs caused by a moved base. Off by default. See [flows](docs/flows.md#keeping-the-base-in-sync).
