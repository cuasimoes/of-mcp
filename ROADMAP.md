# Roadmap

Orientation layer for this fork of of-mcp. Issues are the source of truth for execution; this file is the "why now / why next" view. `docs/SPRINT_PROGRESS.md` is inherited from upstream ([mojenmojen/of-mcp](https://github.com/mojenmojen/of-mcp)) and its issue numbers are upstream's, not this repo's.

## Current direction: reachable by cloud agents

v1.35.0 ([#31](https://github.com/cuasimoes/of-mcp/issues/31), [PR #32](https://github.com/cuasimoes/of-mcp/pull/32), merged 2026-12-19) added an opt-in HTTP transport, so cloud agents can reach the server through a gateway that handles sign-in. Exposure starts read-only. **Write tools stay off the remote allowlist until #34 merges** (decided 2026-12-20): remote calls are slower and more likely to be retried, and this fork still re-sends a timed-out write.

## Next up

Ordered. Start from the top unless something else is on fire.

1. **[#34](https://github.com/cuasimoes/of-mcp/issues/34)** — port upstream's write-safety fixes: timed-out writes re-sent, duplicate project names resolving differently per tool, ambiguous folder names taking the first match, `repeatFrom: "due"` drifting, and adds that report failure after creating the item. Blocks remote write access. Ships as 2.0.0, because the name-resolution changes are breaking.
2. **[#30](https://github.com/cuasimoes/of-mcp/issues/30) + [#28](https://github.com/cuasimoes/of-mcp/issues/28)** — marking a project reviewed never updates Last Reviewed, and month intervals drift. #28 repairs the review test harness needed to verify the fix. Independent of #34, so it can go first if review dates start to bite.
3. **[#33](https://github.com/cuasimoes/of-mcp/issues/33) + [#29](https://github.com/cuasimoes/of-mcp/issues/29)** — read tools show dates with their time, and a bare date gets OmniFocus's default time rather than midnight. After #34: start from upstream's #139, which did this for `get_task_by_id` only, and extend it to the list tools. #29's done-when can only be checked through the tools once #33 lands, so do them together.

## Later

- **[#24](https://github.com/cuasimoes/of-mcp/issues/24)** — batch tag resolution rescans every tag per reference. The timeout risk is reasoned from the call pattern, not observed; measure a realistic batch before choosing a fix.
- **[#25](https://github.com/cuasimoes/of-mcp/issues/25)** — `Parent > Child` tag paths are parsed in two places that already disagree. Tidying; do it with the next change to tag-path syntax, or add cross-reference comments in the meantime.

## Upstream

**Port, don't merge** (decided 2026-12-20). Upstream has moved on independently since the last sync in June 2026, and both forks fixed some of the same problems differently, so a trial merge conflicts in 19 files. Port fixes one at a time, decide each overlap on its merits, and record the choice and its reason in the PR. Upstream's `docs/WHATS_NEW.md` is the quickest read of what changed there. Version numbers stay on this fork's own line.

Known still to port, outside #34: upstream #139 (dates with their time), with #33.
