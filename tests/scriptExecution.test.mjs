#!/usr/bin/env node
// Tests at the real throw site (issues #152 and #154).
//
// These need no OmniFocus: a script name that does not exist fails before any
// osascript call, which is enough to pin the shape of what executeOmniFocusScript
// throws. Before #152 it threw a plain object and every tool handler printed
// "[object Object]".

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Note on the bundles: test:unit builds errors.ts on its own AND inlines it into
// scriptExecution.mjs, so each bundle carries its own copy of the OmniFocusError
// class. Structural checks (instanceof Error, isStructuredError) work across the
// two, which is what the assertions below rely on; `instanceof OmniFocusError`
// across bundles would silently be false.

// Set before importing, because the logger reads it when the module loads.
process.env.LOG_LEVEL = 'silent';
const { executeOmniFocusScript } = await import('../dist/test-build/scriptExecution.mjs');
const { isStructuredError } = await import('../dist/test-build/errors.mjs');

test('a failure is thrown as a real Error carrying its message', async () => {
  await assert.rejects(
    executeOmniFocusScript('@thisScriptDoesNotExist.js'),
    (error) => {
      assert.ok(error instanceof Error, 'must be an Error');
      // What the tool handlers would show the user.
      const shown = error instanceof Error ? error.message : String(error);
      assert.match(shown, /thisScriptDoesNotExist\.js/);
      assert.ok(!shown.includes('[object Object]'));
      return true;
    }
  );
});

test('the thrown Error is still a structured error', async () => {
  await assert.rejects(
    executeOmniFocusScript('@thisScriptDoesNotExist.js'),
    (error) => {
      assert.ok(isStructuredError(error));
      assert.equal(error.success, false);
      assert.equal(typeof error.error.code, 'string');
      return true;
    }
  );
});

test('a write that fails before osascript starts is still a clean failure', async () => {
  // Reading the script file throws before the child process is created, so
  // nothing reached OmniFocus. The name is a write script's, so this fails only
  // if the dispatch flag is wired wrongly -- which would tell every caller with
  // a missing script that their change may have been applied (issue #154).
  await assert.rejects(
    executeOmniFocusScript('/tmp/of-mcp-no-such-directory/addFolder.js'),
    (error) => {
      assert.ok(
        !/may still have been applied/.test(error.message),
        `warned about an unapplied change: ${error.message}`
      );
      assert.notEqual(error.error.code, 'WRITE_UNVERIFIED');
      assert.notEqual(error.error.code, 'TIMEOUT_WRITE_UNVERIFIED');
      return true;
    }
  );
});

// End to end through the real child process, with a stand-in `osascript` as
// the only thing on PATH, so nothing reaches OmniFocus. The stand-in counts its runs and
// fails the way an unavailable OmniFocus does: an error that is retryable on
// its own, so only the dispatch rule can stop the retries (issue #154).
test('a write that fails after osascript starts runs once and says it may have landed', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createAppUnavailableError } = await import('../dist/test-build/errors.mjs');
  assert.equal(createAppUnavailableError().error.retryable, true, 'the stand-in failure must be retryable');

  const dir = mkdtempSync(join(tmpdir(), 'of-mcp-fake-osascript-'));
  const runs = join(dir, 'runs');
  writeFileSync(runs, '');
  writeFileSync(
    join(dir, 'osascript'),
    `#!/bin/sh\necho run >> "${runs}"\necho "execution error: Application isn't running. (-600)" >&2\nexit 1\n`,
    { mode: 0o755 }
  );
  // PATH holds the stand-in's directory and nothing else, so the real
  // /usr/bin/osascript can't be found even if the stand-in were missing. exec()
  // runs its command through /bin/sh by absolute path, and the stand-in uses
  // only shell builtins, so nothing else needs PATH.
  const savedPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    // Before anything is dispatched, check the shell resolves `osascript` to
    // the stand-in. If it didn't, the call below would run a real add_folder.
    const resolved = execFileSync('/bin/sh', ['-c', 'command -v osascript'], { env: { PATH: dir } })
      .toString().trim();
    assert.equal(resolved, join(dir, 'osascript'), 'osascript does not resolve to the stand-in; refusing to dispatch');

    await assert.rejects(
      executeOmniFocusScript('@addFolder.js', { name: 'SMOKE-154-folder' }),
      (error) => {
        assert.equal(error.error.type, 'app_unavailable');
        assert.equal(error.error.code, 'WRITE_UNVERIFIED');
        assert.match(error.message, /may still have been applied/);
        return true;
      }
    );
    // Exactly one run: not zero (the stand-in never ran) and not more (a retry)
    assert.equal(readFileSync(runs, 'utf8'), 'run\n', 'the stand-in should have run exactly once');
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
