# Read-only renewal planning on isolated UAT

Enable `CLIENTOPS_RENEWAL_PLANNER=true` only on isolated ClientOps UAT with the existing verified private Sales OAuth connection, native cutover, simulation and paid explanations off. No new scope, browser route or migration is required.

`plan_renewal` lists active or paused engagements currently owned by the authenticated salesperson. Select one returned `engagement_id`. Optional `baseline_quote_id` resolves an explicit accepted baseline choice for the same owned client. Optional `goal` is `renew`, `expand`, `reduce` or `re_engage`. Optional `rate_lines` contains active `rate_id` values from the preview's returned `available_rates` and positive integer quantities. Optional `planned_budget` is a hypothetical salesperson-supplied planning input.

The result separates dated recorded facts, aggregate related campaign observations, possible plays and unknowns. A stored health score or renewal risk remains recorded data. Attendance and explicit consultation interest are observations. They do not prove renewal intent or that a campaign caused interest. A missing, unfinalized or incomplete campaign report returns null counts instead of zero.

`estimate` is read-only and non-binding. Renew-similar pricing requires verified stored rate identity mapped to one active rate with the same service. Custom historical pricing, discounts, inactive rates, service mismatches and ambiguous matches return a current-price blocker instead of rolling forward. Explicit expand or reduce selections use only the returned active catalogue rates. Mixed currencies or invalid quantities block totals. Planned budget variance is only an estimate against the supplied planning number.

No tables are written. Disable `CLIENTOPS_RENEWAL_PLANNER` to remove the tool. Existing renewal and inactivity alerts remain.
