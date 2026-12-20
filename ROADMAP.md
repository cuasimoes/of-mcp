# Roadmap

Orientation layer for this fork of of-mcp. Issues are the source of truth for execution; this file is the "why now / why next" view. `docs/SPRINT_PROGRESS.md` is inherited from upstream ([mojenmojen/of-mcp](https://github.com/mojenmojen/of-mcp)) and its issue numbers are upstream's, not this repo's.

## Current direction: reachable by cloud agents

v1.35.0 ([#31](https://github.com/cuasimoes/of-mcp/issues/31), [PR #32](https://github.com/cuasimoes/of-mcp/pull/32), merged 2026-12-19) added an opt-in HTTP transport, so cloud agents can reach the server through a gateway that handles sign-in. Exposure starts read-only.

v2.0.0 ([#34](https://github.com/cuasimoes/of-mcp/issues/34), [PR #35](https://github.com/cuasimoes/of-mcp/pull/35), merged 2026-12-20) ported upstream's write-safety fixes: a write is never retried once sent, shared project and folder names resolve to the one live item or fail closed, `repeatFrom: "due"` no longer drifts, and adds reject impossible dates and report what they applied. It is live on a Mac only after a pull, `npm ci`, build and Claude.app restart there.

**Write tools stay off the remote allowlist until #36 and #37 merge** (decided 2026-12-20, extending the earlier #34 gate). #34's live QA found two gaps of the same kind it fixed: a task name still deletes its first match, and edit tools still roll impossible dates forward.

## Next up

Ordered. Start from the top unless something else is on fire.

1. **[#36](https://github.com/cuasimoes/of-mcp/issues/36)** — removing a task by name deletes the first match, and the single and batch tools match names differently. Irreversible once writes are remote. Reuses #34's `resolveProjectRef` pattern. Blocks remote write access.
2. **[#37](https://github.com/cuasimoes/of-mcp/issues/37)** — edit tools accept impossible dates and roll them forward. #34 fixed adds only; swap edits onto `parseDateStrict`. Blocks remote write access.
3. **[#39](https://github.com/cuasimoes/of-mcp/issues/39)** — `npm audit` reports 2 critical and 3 high findings in runtime dependencies, mostly under the MCP SDK and the HTTP stack that takes outside traffic. Hardening before remote access widens, not a blocker for writes. Non-breaking `npm audit fix` first; zod's fix is a major version, decide it separately.
4. **[#38](https://github.com/cuasimoes/of-mcp/issues/38)** — the live tag test still expects add tools to create tags. Needs a live OmniFocus, so pair it with the live checks for #36 or #37.
5. **[#30](https://github.com/cuasimoes/of-mcp/issues/30) + [#28](https://github.com/cuasimoes/of-mcp/issues/28)** — marking a project reviewed never updates Last Reviewed, and month intervals drift. #28 repairs the review test harness needed to verify the fix. Independent of the write gate, so it can go first if review dates start to bite.
6. **[#33](https://github.com/cuasimoes/of-mcp/issues/33) + [#29](https://github.com/cuasimoes/of-mcp/issues/29)** — read tools show dates with their time, and a bare date gets OmniFocus's default time rather than midnight. Start from upstream's #139, which did this for `get_task_by_id` only, and extend it to the list tools. #29's done-when can only be checked through the tools once #33 lands, so do them together.

## Later

- **[#24](https://github.com/cuasimoes/of-mcp/issues/24)** — batch tag resolution rescans every tag per reference. The timeout risk is reasoned from the call pattern, not observed; measure a realistic batch before choosing a fix.
- **[#25](https://github.com/cuasimoes/of-mcp/issues/25)** — `Parent > Child` tag paths are parsed in two places that already disagree. Tidying; do it with the next change to tag-path syntax, or add cross-reference comments in the meantime.

## Upstream

**Port, don't merge** (decided 2026-12-20). Upstream has moved on independently since the last sync in June 2026, and both forks fixed some of the same problems differently, so a trial merge conflicts in 19 files. Port fixes one at a time, decide each overlap on its merits, and record the choice and its reason in the PR. Upstream's `docs/WHATS_NEW.md` is the quickest read of what changed there. Version numbers stay on this fork's own line.

Known still to port:
- Upstream #139 (dates with their time), with #33.
- Upstream #140 (`get_task_by_id` shows whether a task is flagged). Small; not a write-safety fix, so not yet scheduled.

Known gap in upstream too: in `edit_item`, an ambiguous `newProjectName` is caught only after the item's other edits, including tag creation, have been applied (upstream #150). No issue yet.
