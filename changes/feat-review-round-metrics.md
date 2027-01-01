- `crew insights` reports the cache tokens of each review round by the Crew build that ran it, and each attempt
  shows its build. A resumed attempt is now charged the requests made before Crew polled it as running, so tokens
  can move between attempts that shared a session, also in the cost view and token limits. See
  [usage insights](docs/insights.md#review-rounds).
