# Duet operations
- With Duet event wakes enabled, a Duet-origin mission emits one informational
  `app.message.created` / `mission_finished` transition on the `duet` channel.
  No `task_id` or reply is expected. The existing signed subscription, webhook
  fallback, cooldown, and shutdown controls still apply. A successful chief
  process whose final report in this turn says blocked produces a blocked
  mission; a runner failure stays failed. A report is not itself a terminal turn.
  The preview is at most three nonblank report lines and 320 characters, after
  redaction. Without a report the preview is empty, not a copy of runner logs.
- On an authenticated Duet connection, call `get_pr_status` with
  `{"repo":"ernurreen-rgb/example","pr_number":7}`. The installed GitHub CLI
  uses its existing github.com login. Only a fixed metadata query and GETs of
  latest check runs on that head are issued. Read access to pull requests,
  checks and repository metadata suffices; the tool never requests a new
  credential or scope, retrieves the token or runs a mutation. The original
  credential's permissions for other uses do not change. Review decision may
  be null; mergeability can be UNKNOWN while GitHub calculates it. Check URLs
  are GitHub permalinks, not arbitrary CI URLs. More than 300 runs are marked
  truncated. Unavailable data is an error, never a passing check.
- Each `get_team_status` agent includes `availability.state`, `last_error`
  (category, not provider logs), `last_error_at` and `reset_at` (UTC or null).
  These reflect existing local probes, quota windows, live state and recorded
  run outcomes, not a new network probe or a promise about future capacity.
  A later successful run clears an old error as an active limit; its historical
  timestamp stays. If an exhausted window has no known reset, reset stays null.
