#!/usr/bin/env node
// Script-level tests for batchAddItems.js (#164): each item's result says what
// was applied. Tags match regardless of case and a name that matches no tag is
// named in a warning; a date that names no real date fails that item alone,
// before it is created; and once an item exists, a write that throws is
// skipped and named, the item still succeeds and keeps its tempId, and the
// rest of the batch goes on. Runs through the shared harness
// (tests/helpers/omnijsHarness.mjs) with stand-in OmniFocus globals.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, TASK_STATUS, PROJECT_STATUS, FOLDER_STATUS, tag as makeTag, tagClass } from './helpers/omnijsHarness.mjs';

const NO_TAG = 'No tag named "SMOKE-164-missing", so it wasn\'t applied';

// A stand-in world that records each task and project the script makes, in
// order, with the tags added to each. It has one tag, spelled SMOKE-164-Tag.
// A new task keeps the position it was made at, and moveTasks gives it its new
// parent. `rejectDueDateOf` names one item whose dueDate setter throws, as
// OmniFocus might reject a write.
function freshWorld({ rejectDueDateOf } = {}) {
  const created = [];
  const tag = makeTag('SMOKE-164-Tag', 'tag-1');
  function standIn(item, name) {
    item.name = name;
    item.id = { primaryKey: `new-${name}` };
    item.addedTags = [];
    item.addTag = (t) => { item.addedTags.push(t); };
    if (name === rejectDueDateOf) {
      Object.defineProperty(item, 'dueDate', { set() { throw new Error('setter rejected'); } });
    }
    created.push(item);
  }
  function Task(name, position) {
    standIn(this, name);
    this.position = position;
    this.parent = null;
    this.repetitionRule = null;
  }
  Task.Status = TASK_STATUS;
  Task.byIdentifier = () => null;
  function Project(name, container) {
    standIn(this, name);
    this.parentFolder = container || null;
    this.ending = { container: `new-${name}` };
  }
  Project.Status = PROJECT_STATUS;
  function Folder() {}
  Folder.Status = FOLDER_STATUS;
  const globals = {
    flattenedProjects: [],
    flattenedTasks: [],
    flattenedFolders: [],
    flattenedTags: [tag],
    Tag: tagClass([tag]),
    Task,
    Project,
    Folder,
    moveTasks: (tasks, target) => {
      for (const task of tasks) task.parent = target;
    },
    inbox: { ending: { container: 'inbox' } },
  };
  const named = (name) => created.find((item) => item.name === name);
  return { created, tag, globals, named };
}

const resultFor = (reply, name) => reply.results.find((r) => r.name === name);

for (const type of ['task', 'project']) {
  test(`${type}: an existing tag in another case is applied, and a missing one is named in the item's warnings (#164)`, () => {
    const world = freshWorld();
    const reply = runScript('batchAddItems.js', { items: [
      { type, name: 'SMOKE-164-item', tags: ['smoke-164-tag', 'SMOKE-164-missing'] },
    ] }, world.globals);
    assert.equal(reply.results[0].success, true);
    assert.equal(world.created.length, 1);
    assert.deepEqual(world.created[0].addedTags, [world.tag]);
    assert.deepEqual(reply.results[0].warnings, [NO_TAG]);
  });

  test(`${type}: a dueDate that gives an Invalid Date fails that item alone, before it is created (#164)`, () => {
    const world = freshWorld();
    const reply = runScript('batchAddItems.js', { items: [
      { type, name: 'SMOKE-164-batch-bad', dueDate: 'next tuesday' },
      { type, name: 'SMOKE-164-batch-ok' },
    ] }, world.globals);
    assert.deepEqual(reply.results[0], {
      success: false,
      type,
      name: 'SMOKE-164-batch-bad',
      error: 'dueDate "next tuesday" is not a valid date; use YYYY-MM-DD or a full ISO date',
    });
    assert.equal(reply.results[1].success, true);
    assert.deepEqual(world.created.map((item) => item.name), ['SMOKE-164-batch-ok']);
  });

  test(`${type}: a deferDate that is no calendar day fails that item alone, before it is created (#164)`, () => {
    const world = freshWorld();
    const reply = runScript('batchAddItems.js', { items: [
      { type, name: 'SMOKE-164-batch-bad', deferDate: '2026-13-45' },
      { type, name: 'SMOKE-164-batch-ok' },
    ] }, world.globals);
    assert.deepEqual(reply.results[0], {
      success: false,
      type,
      name: 'SMOKE-164-batch-bad',
      error: 'deferDate "2026-13-45" is not a valid date; use YYYY-MM-DD or a full ISO date',
    });
    assert.equal(reply.results[1].success, true);
    assert.deepEqual(world.created.map((item) => item.name), ['SMOKE-164-batch-ok']);
  });

  test(`${type}: a write that throws once the item exists is skipped and named, and the batch goes on (#164)`, () => {
    const world = freshWorld({ rejectDueDateOf: 'SMOKE-164-bad-write' });
    const reply = runScript('batchAddItems.js', { items: [
      { type, name: 'SMOKE-164-bad-write', tempId: 'w1', dueDate: '2026-12-01', flagged: true },
      { type, name: 'SMOKE-164-later' },
      { type: 'task', name: 'SMOKE-164-child', parentTempId: 'w1' },
    ] }, world.globals);

    const written = resultFor(reply, 'SMOKE-164-bad-write');
    assert.equal(written.success, true);
    assert.equal(written.id, 'new-SMOKE-164-bad-write');
    assert.deepEqual(written.warnings, ['Could not set dueDate: Error: setter rejected']);
    assert.equal(world.named('SMOKE-164-bad-write').flagged, true);

    assert.equal(resultFor(reply, 'SMOKE-164-later').success, true);
    assert.ok(world.named('SMOKE-164-later'));

    assert.equal(resultFor(reply, 'SMOKE-164-child').success, true);
    const parent = world.named('SMOKE-164-bad-write');
    const child = world.named('SMOKE-164-child');
    if (type === 'task') {
      assert.equal(child.parent, parent);
    } else {
      assert.equal(child.position, parent.ending);
    }
  });
}

test('task: a subtask of an earlier item whose move throws is reported created, with a warning (#164)', () => {
  const world = freshWorld();
  world.globals.moveTasks = () => { throw new Error('move rejected'); };
  const reply = runScript('batchAddItems.js', { items: [
    { type: 'task', name: 'SMOKE-164-parent', tempId: 'p1' },
    { type: 'task', name: 'SMOKE-164-child', parentTempId: 'p1' },
  ] }, world.globals);
  const child = resultFor(reply, 'SMOKE-164-child');
  assert.equal(child.success, true);
  assert.equal(child.id, 'new-SMOKE-164-child');
  assert.deepEqual(child.warnings,
    ['Could not move the task under its parent task, so it is in the inbox: Error: move rejected']);
});

// This fork reports where each new task landed on its line, read back from
// the task as add_omnifocus_task does (upstream #157).
test('task: the result says where the task landed, read back from it', () => {
  const world = freshWorld();
  const errands = { id: { primaryKey: 'p-errands' }, name: 'SMOKE-project', ending: { container: 'p-errands' } };
  world.globals.flattenedProjects = [errands];
  const RealTask = world.globals.Task;
  world.globals.Task = function (name, position) {
    const task = new RealTask(name, position);
    task.containingProject = position.container === 'p-errands' ? errands : null;
    return task;
  };
  world.globals.Task.Status = TASK_STATUS;
  world.globals.Task.byIdentifier = () => null;
  const reply = runScript('batchAddItems.js', { items: [
    { type: 'task', name: 'SMOKE-in-project', projectId: 'p-errands' },
    { type: 'task', name: 'SMOKE-in-inbox' },
  ] }, world.globals);
  assert.deepEqual(resultFor(reply, 'SMOKE-in-project').location, { type: 'project', name: 'SMOKE-project', id: 'p-errands' });
  assert.deepEqual(resultFor(reply, 'SMOKE-in-inbox').location, { type: 'inbox' });
});

test('task: a location that cannot be read once the task exists leaves it out, and the item still succeeds (#34)', () => {
  const world = freshWorld();
  const RealTask = world.globals.Task;
  world.globals.Task = function (name, position) {
    const task = new RealTask(name, position);
    if (name === 'SMOKE-34-unreadable') {
      Object.defineProperty(task, 'parent', { get() { throw new Error('parent unreadable'); } });
    }
    return task;
  };
  world.globals.Task.Status = TASK_STATUS;
  world.globals.Task.byIdentifier = () => null;
  const reply = runScript('batchAddItems.js', { items: [
    { type: 'task', name: 'SMOKE-34-unreadable', tempId: 'tmp-1' },
    { type: 'task', name: 'SMOKE-34-next' },
  ] }, world.globals);
  const broken = resultFor(reply, 'SMOKE-34-unreadable');
  assert.equal(broken.success, true);
  assert.equal(broken.id, 'new-SMOKE-34-unreadable');
  assert.equal(broken.tempId, 'tmp-1');
  assert.equal('location' in broken, false);
  assert.equal(resultFor(reply, 'SMOKE-34-next').success, true);
  assert.equal(world.created.length, 2);
});

test('an unresolvable tag path fails that item alone, with nothing created for it', () => {
  const world = freshWorld();
  const reply = runScript('batchAddItems.js', { items: [
    { type: 'task', name: 'SMOKE-bad-tag', tags: ['SMOKE-none > SMOKE-child'] },
    { type: 'task', name: 'SMOKE-ok' },
  ] }, world.globals);
  assert.deepEqual(resultFor(reply, 'SMOKE-bad-tag'), {
    success: false,
    type: 'task',
    name: 'SMOKE-bad-tag',
    error: 'Tag path not found: "SMOKE-none > SMOKE-child"',
  });
  assert.deepEqual(world.created.map((item) => item.name), ['SMOKE-ok']);
  assert.deepEqual(world.globals.Tag.created, []);
});
