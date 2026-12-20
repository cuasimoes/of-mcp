# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Development Commands

```bash
# Build the project
npm run build

# Start development (watch mode)
npm run dev

# Start the server
npm run start

# Typecheck only (~1s)
npm run typecheck

# Run the automated tests
# (esbuild-bundles the pure modules under test, the src/http modules and
#  src/server.ts, then runs node:test; needs neither a full build nor OmniFocus)
npm test

# OmniFocus integration scripts (tests/test-*.mjs) require manual runs against a
# live OmniFocus, and import the UNBUNDLED tree — run build:tsc first, since
# `npm run build` produces only a bundled dist/server.js:
npm run build:tsc && node tests/test-planned-date.mjs
```

`npm run build` typechecks and then bundles to a single `dist/server.js` with esbuild.
`npm run build:tsc` emits the unbundled per-file tree instead (`dist/tools/…`), which is
what the integration harnesses import. Both copy the OmniJS script files into `dist/`.

`tsc` used to OOM on this repo, and this file previously said so. That is fixed —
the cause was `"moduleResolution": "node"` in `tsconfig.json`. Do not route around
`npm run build`; if it fails, that is a real type error. See
`docs/TSC_OOM_TROUBLESHOOTING.md`.

## Architecture Overview

This is an enhanced Model Context Protocol (MCP) server that provides AI assistants with comprehensive OmniFocus task management capabilities through AppleScript and OmniJS integration.

### Core Architecture

**MCP Server Entry Point**: `src/server.ts`
- Registers 31 tools for OmniFocus operations
- Uses `@modelcontextprotocol/sdk` for MCP protocol handling
- Supports both individual and batch operations (with true batching for 9-12x performance)

**Tool Organization**: 
- `src/tools/definitions/` - MCP tool definitions with schemas and handlers
- `src/tools/primitives/` - Core implementation functions
- Tools mirror each other between definitions (MCP interface) and primitives (implementation)

**Script Execution Architecture**:
- `src/utils/scriptExecution.ts` - Executes OmniJS scripts within OmniFocus
- `src/utils/omnifocusScripts/` - Collection of .js files containing OmniJS code
- `src/utils/applescriptUtils.ts` - AppleScript string escaping and JSON handling utilities

### Key Components

**Perspective Engine** (`src/utils/perspectiveEngine.ts`):
- Advanced filtering system beyond native OmniFocus capabilities
- Supports complex queries combining status, dates, estimates, tags, and projects

**Custom Perspective Support**:
- Native integration with OmniFocus `Perspective.Custom` API
- Hierarchical task display with tree visualization
- Tools: `listCustomPerspectives`, `getCustomPerspectiveTasks`

### Tool Categories

1. **Task Management**: `add_omnifocus_task`, `edit_item`, `remove_item`, `get_task_by_id`, `search_tasks`
2. **Project Management**: `add_project`, `list_projects`, `get_project_by_id`, `duplicate_project`
3. **Folder Management**: `add_folder`, `get_folder_by_id`
4. **Tag Management**: `list_tags`, `edit_tag`
5. **Batch Operations**: `batch_add_items`, `batch_edit_items`, `batch_remove_items`, `batch_filter_tasks` (true batching - 9-12x faster)
6. **Built-in Perspectives**: `get_inbox_tasks`, `get_flagged_tasks`, `get_forecast_tasks`, `get_tasks_by_tag`
7. **Advanced Filtering**: `filter_tasks` (most powerful filtering engine)
8. **Custom Perspectives**: `list_custom_perspectives`, `get_custom_perspective_tasks`
9. **Review Workflow**: `get_projects_for_review`, `batch_mark_reviewed`
10. **Analytics**: `get_today_completed_tasks`, `get_completion_stats`
11. **Utility**: `get_server_version`, `diagnose_connection`, `get_system_health`

## Development Notes

**macOS-Only**: This project requires macOS and OmniFocus 3+ to function. OmniFocus Pro is required for custom perspective features.

**Script Execution Pattern**:
- OmniJS scripts (.js files) contain the actual OmniFocus automation logic
- TypeScript functions execute these scripts via `executeOmniFocusScript()`
- Results are parsed as JSON and returned through MCP protocol

**Error Handling**: AppleScript execution errors are caught and propagated through the MCP protocol with descriptive error messages. `executeOmniFocusScript` throws an `OmniFocusError`, a real `Error` that also carries the structured fields, so the usual `error instanceof Error ? error.message : String(error)` unwrapping in tool handlers shows the message rather than `[object Object]`.

**Retry policy** (`src/utils/retryPolicy.ts`): killing the `osascript` subprocess after the 30-second timeout does not stop the script already running inside OmniFocus, so retrying a timed-out write applies it again (upstream once saw one `add_folder` call create four folders). `executeOmniFocusScript` sets a `dispatched` flag just before it starts `osascript`, and the policy keys on that flag rather than on the error's type: any failure after dispatch may have written, including an exit-0 run whose output won't parse.

Two separate questions decide what happens after a failure, and they must not be merged: `isRetrySafeScript()` asks whether the script may be run again, and `mayHaveWritten()` asks whether it could have changed anything. A write that fails after dispatch is never retried, and its error says the change may already have been applied. A read can be unsafe to repeat without being a write (`diagnoseConnection`, `getCustomPerspectiveTasks`), and its error must not claim a change may have landed.

**Every OmniJS script is listed in `READ_SCRIPTS` or `WRITE_SCRIPTS`, and a write is never retried.** Add each new script to one of them. An unlisted script counts as unsafe to repeat and as possibly having written, which fails in the harmless direction. A read that must not be repeated also goes in `NOT_REPEATABLE_READS`, with its reason next to it; that set is typed against the read list, so a misspelled entry is a compile error. `tests/retryPolicy.test.mjs` fails if a script file is in neither list, if a listed name has no file, or if a retry-safe script contains an obvious mutation call. That last check is a heuristic: it misses writes made by plain property assignment (`editTag.js` writes that way), so classify deliberately.

**Subtask Support**: Enhanced with hierarchical task relationships using `parentTaskName` or `parentTaskId` parameters.

**Testing**: `npm test` runs the automated suite, which needs no OmniFocus: unit tests for the pure TypeScript utilities and for `lib/sharedUtils.js`, and script-level tests that run the OmniJS scripts in `node:vm` with stand-in OmniFocus globals. The shared harness is `tests/helpers/omnijsHarness.mjs`; it mirrors the parameter injection and `sharedUtils.js` splice in `executeOmniFocusScript()`, so keep the two in step. Write tests first wherever the logic can be tested this way. Live OmniFocus behaviour still needs the manual `tests/test-*.mjs` runs.

**Ported code cites upstream's issue numbers.** Comments and test names in code ported from upstream ([mojenmojen/of-mcp](https://github.com/mojenmojen/of-mcp)) keep upstream's issue numbers, such as #132, #149 or #164. Those are upstream issues, not this repo's; `docs/WHATS_NEW.md` says which upstream release and issue each port came from.

## Performance Guidelines

See `docs/PERFORMANCE_AND_PATTERNS.md` for comprehensive documentation. Key rules:

**Avoid `whose()` for complex queries** - Use manual iteration instead:
```javascript
// BAD (25+ seconds)
doc.flattenedTasks.whose({completed: false, dueDate: {">": start}})

// GOOD (sub-second)
flattenedTasks.filter(t => !t.completed && t.dueDate > start)
```

**Use pure OmniJS for bulk operations** - 13-67x faster than JXA:
```javascript
app.evaluateJavascript(`(() => {
  // All logic in OmniJS context
  return JSON.stringify(flattenedTasks.map(t => ({...})));
})()`)
```

**Shared utilities** - `lib/sharedUtils.js` is auto-injected into scripts at runtime. Available functions:
- `parseLocalDate(dateStr)` - Parse dates as local time. Lenient: it rolls an impossible date forward
- `parseDateStrict(dateStr)` - Parse a date argument strictly: a `Date`, or `null` when it names no real date (a bare `YYYY-MM-DD` that isn't a calendar day, or any other string that gives an Invalid Date). The add scripts (`addTask.js`, `addProject.js`, `batchAddItems.js`) check every date with it before creating anything
- `buildRRule(rule)` - Build iCal RRULE strings
- `buildRepetitionRule(rruleString, repeatFrom)` - The one place a `Task.RepetitionRule` is built. `"due"` or no `repeatFrom` gives a fixed schedule based on the due date, never the DueDate repetition method, which OmniFocus stores as "due again after completion"; `"completion"` gives the DeferUntilDate method
- `resolveFolderRef(folderName, allFolders)` - Resolve a folder by name or "Parent > Child" path; returns `{ folder, matches, ambiguous }` so callers fail closed on duplicates
- `formatAmbiguousFolderError(folderName, matches, idParam)` - The one error message for an ambiguous folder name; `idParam` is the calling tool's folder-ID parameter
- `getFolderPath(folder)` - A folder's full "Parent > Child" path; throws if the parent chain can't be read
- `resolveProjectRef(projectName, projects)` - Resolve a project by name under the duplicate-name rule: a unique name as is; among several, the single Active or On Hold one outside a dropped folder; otherwise `ambiguous`. Returns `{ project, matches, ambiguous }`. Every lookup that picks a single project by name uses it; `batch_filter_tasks`' `projectNames` filter deliberately takes every project of the name instead
- `formatAmbiguousProjectError(projectName, matches, idParam)` - The one error message for an ambiguous project name, listing each candidate's folder path, ID and status; `idParam` is the calling tool's project-ID parameter
- `resolveTagRefs(refs, { createIfMissing })` - Resolve tag references by ID, "Parent > Child" path or active name. The edit tools pass `createIfMissing: true`; the add tools pass `false`, so they never create a tag and a name that matches nothing becomes a warning

**Bridge-only operations** - These require `evaluateJavascript()`:
- Tag assignment
- Repetition rules (`Task.RepetitionRule`)
- Planned date setting
- Moving tasks between projects

**Version Management**:
- **IMPORTANT**: Bump the version in `package.json` every time code changes are made
- **IMPORTANT**: Update `README.md` when adding new tools or features
- **IMPORTANT**: Update `docs/WHATS_NEW.md` with user-facing changes (this document helps AI assistants understand new capabilities)
- The version in `src/server.ts` is read automatically from `package.json` (single source of truth)
- Use semantic versioning: patch (x.x.X) for fixes, minor (x.X.0) for new features, major (X.0.0) for breaking changes
- The `get_server_version` tool allows verifying which version is running in a Claude session

## Public repository and the live server

- **No real OmniFocus names in anything published.** This repository is public. Never put a real OmniFocus project, folder, task or tag name in code, tests, docs, commit messages, issues, PRs or their comments; counts are fine. Use placeholders such as `<a folder>` or `SMOKE-<N>-project`, and give disposable live-check items names starting `SMOKE-<N>-` so they can be counted and cleaned up. Before committing, pushing or posting, check the text for every real name the session has seen. Git history and GitHub's edit history keep what was pushed or posted, so a name can't be fully withdrawn afterwards.
- **Never build in the main checkout while working on a change.** The configured server runs from the main checkout and reads its OmniJS scripts from `dist/` on every call, so `npm run build` there changes the live server immediately, before review. Build and test in a separate worktree.
- **A merge isn't live until every Mac that runs the server has it.** After merging, each Mac running the server (meme included) needs `git pull --ff-only`, `npm ci`, `npm run build` and a reconnect of every session that uses of-mcp. The scripts change on the rebuild, but the TypeScript layer only on restart, so until the reconnect a session runs a mix of old and new code. `get_server_version` (`build.commit`, `buildStale`) confirms what a session is running.
