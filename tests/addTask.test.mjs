#!/usr/bin/env node
// Script-level tests for addTask.js: it reports where the new task landed,
// so add_omnifocus_task's reply names the real location (#157). Runs through
// the shared harness (tests/helpers/omnijsHarness.mjs) with stand-in
// OmniFocus globals.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, TASK_STATUS } from './helpers/omnijsHarness.mjs';
import { addRepetitionGlobals, tag as makeTag, tagClass } from './helpers/omnijsHarness.mjs';

// A stand-in world that places tasks as OmniFocus does. A task created at a
// project's `ending` sits under the project's root task, a parent whose
// `.project` is set. An inbox task has no parent. moveTasks re-parents a task
// and gives it its new parent's project. `landIn` ('inbox' or a project ID)
// makes `new Task` put every task there, whatever was asked for, so a test can
// tell the read-back apart from the request.
function freshWorld({ landIn } = {}) {
  const errands = { id: { primaryKey: 'p-errands' }, name: 'Errands', ending: { container: 'p-errands' } };
  const other = { id: { primaryKey: 'p-other' }, name: 'Other', ending: { container: 'p-other' } };
  const parent = { id: { primaryKey: 't-parent' }, name: 'Plan trip', parent: null, containingProject: null };
  const projectsById = { 'p-errands': errands, 'p-other': other };
  function Task(name, position) {
    this.name = name;
    this.id = { primaryKey: `new-${name}` };
    this.repetitionRule = null;
    const project = projectsById[landIn || position.container] || null;
    this.parent = project ? { project } : null;
    this.containingProject = project;
    this.addTag = () => {};
  }
  Task.Status = TASK_STATUS;
  const globals = {
    flattenedProjects: [errands, other],
    flattenedTasks: [parent],
    flattenedTags: [],
    Task,
    moveTasks: (tasks, target) => {
      for (const task of tasks) {
        task.parent = target;
        task.containingProject = target.containingProject || null;
      }
    },
    inbox: { ending: { container: 'inbox' } },
  };
  return globals;
}

test('projectId only: reports the project, not the inbox (#157)', () => {
  const result = runScript('addTask.js', { name: 'Buy milk', projectId: 'p-errands' }, freshWorld());
  assert.equal(result.success, true);
  assert.deepEqual(result.location, { type: 'project', name: 'Errands', id: 'p-errands' });
});

test('projectName only: reports the matched project', () => {
  const result = runScript('addTask.js', { name: 'Buy milk', projectName: 'other' }, freshWorld());
  assert.deepEqual(result.location, { type: 'project', name: 'Other', id: 'p-other' });
});

test('no project or parent: reports the inbox', () => {
  const result = runScript('addTask.js', { name: 'Buy milk' }, freshWorld());
  assert.deepEqual(result.location, { type: 'inbox' });
});

test('parent task: reports the parent', () => {
  const result = runScript('addTask.js', { name: 'Book hotel', parentTaskId: 't-parent' }, freshWorld());
  assert.deepEqual(result.location, { type: 'parentTask', name: 'Plan trip', id: 't-parent' });
});

test('read-back wins: a task that lands in a different project is reported there', () => {
  const result = runScript('addTask.js', { name: 'Buy milk', projectId: 'p-errands' }, freshWorld({ landIn: 'p-other' }));
  assert.equal(result.success, true);
  assert.deepEqual(result.location, { type: 'project', name: 'Other', id: 'p-other' });
});

test('a task that lands in the inbox although a project was asked for is reported in the inbox', () => {
  const result = runScript('addTask.js', { name: 'Buy milk', projectId: 'p-errands' }, freshWorld({ landIn: 'inbox' }));
  assert.equal(result.success, true);
  assert.deepEqual(result.location, { type: 'inbox' });
});

test('a subtask whose move did not happen is reported in the inbox, not under the parent', () => {
  const world = freshWorld();
  world.moveTasks = () => {};
  const result = runScript('addTask.js', { name: 'Book hotel', parentTaskId: 't-parent' }, world);
  assert.equal(result.success, true);
  assert.deepEqual(result.location, { type: 'inbox' });
});

test('an unreadable location still reports success, with no location (#154)', () => {
  // The task already exists by the time its location is read, so a failure
  // here must not be reported: a caller told "failed" retries and duplicates it.
  const world = freshWorld();
  const RealTask = world.Task;
  world.Task = function (name, position) {
    const task = new RealTask(name, position);
    Object.defineProperty(task, 'containingProject', {
      get() { throw new Error('containingProject unreadable'); },
    });
    return task;
  };
  world.Task.Status = TASK_STATUS;
  const result = runScript('addTask.js', { name: 'Buy milk', projectId: 'p-errands' }, world);
  assert.equal(result.success, true);
  assert.equal(result.taskId, 'new-Buy milk');
  assert.equal(result.location, undefined);
});

// #164: the result says what was applied. Tags match regardless of case and a
// name that matches no tag is named in a warning; a date that names no real
// date fails the add before anything is created; and once the task exists, a
// write that throws is skipped and named, and the add still succeeds.

const NO_TAG = 'No tag named "SMOKE-164-missing", so it wasn\'t applied';

// A stand-in world that records each task `new Task` makes, with the tags
// added to it. It has one tag, spelled SMOKE-164-Tag, and one existing task to
// be a parent. `rejectSetterOf` names a property whose setter throws on every
// new task, as OmniFocus might reject a write.
function recordingWorld({ rejectSetterOf } = {}) {
  const created = [];
  const tag = makeTag('SMOKE-164-Tag', 'tag-1');
  const parent = { id: { primaryKey: 't-parent' }, name: 'SMOKE-164-parent', parent: null, containingProject: null };
  function Task(name) {
    this.name = name;
    this.id = { primaryKey: `new-${name}` };
    this.repetitionRule = null;
    this.parent = null;
    this.containingProject = null;
    this.addedTags = [];
    this.addTag = (t) => { this.addedTags.push(t); };
    if (rejectSetterOf) {
      Object.defineProperty(this, rejectSetterOf, { set() { throw new Error('setter rejected'); } });
    }
    created.push(this);
  }
  Task.Status = TASK_STATUS;
  addRepetitionGlobals(Task);
  const globals = {
    flattenedProjects: [],
    flattenedTasks: [parent],
    flattenedTags: [tag],
    Tag: tagClass([tag]),
    Task,
    moveTasks: (tasks, target) => {
      for (const task of tasks) task.parent = target;
    },
    inbox: { ending: { container: 'inbox' } },
  };
  return { created, tag, globals };
}

test('tags: an existing tag in another case is applied as OmniFocus spells it, and a missing one is named (#164)', () => {
  const world = recordingWorld();
  const result = runScript('addTask.js',
    { name: 'SMOKE-164-task', tags: ['smoke-164-tag', 'SMOKE-164-missing'] }, world.globals);
  assert.equal(result.success, true);
  assert.equal(world.created.length, 1);
  assert.deepEqual(world.created[0].addedTags, [world.tag]);
  assert.deepEqual(result.tags, ['SMOKE-164-Tag']);
  assert.deepEqual(result.warnings, [NO_TAG]);
});

test('a repetition rule whose constructor throws leaves the task created, not repeating, with one warning (#164)', () => {
  const world = recordingWorld();
  world.globals.Task.RepetitionRule = function () { throw new Error('rule rejected'); };
  const result = runScript('addTask.js',
    { name: 'SMOKE-164-task', repetitionRule: { frequency: 'daily' } }, world.globals);
  assert.equal(result.success, true);
  assert.equal(result.isRepeating, false);
  assert.deepEqual(result.warnings, ['Could not set repetition rule: Error: rule rejected']);
});

test('a dueDate that gives an Invalid Date fails the add and creates no task (#164)', () => {
  const world = recordingWorld();
  const result = runScript('addTask.js', { name: 'SMOKE-164-task', dueDate: 'next tuesday' }, world.globals);
  assert.equal(result.success, false);
  assert.equal(result.error, 'dueDate "next tuesday" is not a valid date; use YYYY-MM-DD or a full ISO date');
  assert.equal(world.created.length, 0);
});

test('a deferDate that is no calendar day fails the add and creates no task (#164)', () => {
  const world = recordingWorld();
  const result = runScript('addTask.js', { name: 'SMOKE-164-task', deferDate: '2026-13-45' }, world.globals);
  assert.equal(result.success, false);
  assert.equal(result.error, 'deferDate "2026-13-45" is not a valid date; use YYYY-MM-DD or a full ISO date');
  assert.equal(world.created.length, 0);
});

test('a write that throws once the task exists is skipped and named, and a later write still lands (#164)', () => {
  const world = recordingWorld({ rejectSetterOf: 'dueDate' });
  const result = runScript('addTask.js',
    { name: 'SMOKE-164-task', dueDate: '2026-12-01', flagged: true }, world.globals);
  assert.equal(result.success, true);
  assert.equal(result.taskId, 'new-SMOKE-164-task');
  assert.deepEqual(result.warnings, ['Could not set dueDate: Error: setter rejected']);
  assert.deepEqual(result.notApplied, ['dueDate']);
  assert.equal(world.created.length, 1);
  assert.equal(world.created[0].flagged, true);
});

test('a subtask whose move under its parent throws is reported created, in the inbox, with a warning (#164)', () => {
  const world = recordingWorld();
  world.globals.moveTasks = () => { throw new Error('move rejected'); };
  const result = runScript('addTask.js', { name: 'SMOKE-164-task', parentTaskId: 't-parent' }, world.globals);
  assert.equal(result.success, true);
  assert.equal(result.taskId, 'new-SMOKE-164-task');
  assert.deepEqual(result.location, { type: 'inbox' });
  assert.deepEqual(result.warnings,
    ['Could not move the task under its parent task, so it is in the inbox: Error: move rejected']);
});

test('a subtask whose move throws and whose location then cannot be read is still reported in the inbox (#164 review)', () => {
  const world = recordingWorld();
  world.globals.moveTasks = (tasks) => {
    for (const task of tasks) {
      Object.defineProperty(task, 'parent', { get() { throw new Error('parent unreadable'); } });
    }
    throw new Error('move rejected');
  };
  const result = runScript('addTask.js', { name: 'SMOKE-164-task', parentTaskId: 't-parent' }, world.globals);
  assert.equal(result.success, true);
  assert.deepEqual(result.location, { type: 'inbox' });
  assert.deepEqual(result.warnings,
    ['Could not move the task under its parent task, so it is in the inbox: Error: move rejected']);
});

// Wrap the world's Task so `breakIt` can make each new task fail on a later
// read or write, as an OmniJS proxy might once the task exists.
function breakNewTasks(world, breakIt) {
  const RealTask = world.globals.Task;
  function Task(...args) {
    RealTask.apply(this, args);
    breakIt(this);
  }
  Object.assign(Task, RealTask);
  world.globals.Task = Task;
}

test('a tag whose addTag throws once the task exists is named in a warning, and the add still succeeds (#34)', () => {
  const world = recordingWorld();
  breakNewTasks(world, (task) => { task.addTag = () => { throw new Error('addTag rejected'); }; });
  const result = runScript('addTask.js', { name: 'SMOKE-34-task', tags: ['SMOKE-164-Tag'] }, world.globals);
  assert.equal(result.success, true);
  assert.equal(world.created.length, 1);
  assert.equal(result.taskId, 'new-SMOKE-34-task');
  assert.deepEqual(result.tags, []);
  assert.deepEqual(result.warnings, ['Could not add tag "SMOKE-164-Tag": Error: addTag rejected']);
});

test('a task whose ID cannot be read once it exists is still reported created, without an ID (#34)', () => {
  const world = recordingWorld();
  breakNewTasks(world, (task) => {
    Object.defineProperty(task, 'id', { get() { throw new Error('id unreadable'); } });
  });
  const result = runScript('addTask.js', { name: 'SMOKE-34-task' }, world.globals);
  assert.equal(result.success, true);
  assert.equal(world.created.length, 1);
  assert.equal(result.taskId, undefined);
  assert.equal(result.name, 'SMOKE-34-task');
});

// This fork's tag resolver on the add path: an entry is a tag ID, a
// "Parent > Child" path or an active tag's name, and the add tools never
// create a tag (upstream #164). Stand-ins: SMOKE-parent > SMOKE-child, and a
// dropped SMOKE-old.
function tagWorld() {
  const world = recordingWorld();
  const parentTag = makeTag('SMOKE-parent', 'tag-parent');
  const childTag = makeTag('SMOKE-child', 'tag-child', { parent: parentTag });
  const droppedTag = makeTag('SMOKE-old', 'tag-old', { effectiveActive: false });
  const tags = [world.tag, parentTag, childTag, droppedTag];
  world.globals.flattenedTags = tags;
  world.globals.Tag = tagClass(tags);
  return { ...world, childTag };
}

test('tags: an ID and a path resolve, and a tag named twice is applied once', () => {
  const world = tagWorld();
  const result = runScript('addTask.js',
    { name: 'SMOKE-task', tags: ['tag-child', 'SMOKE-parent > SMOKE-child', 'smoke-164-tag'] }, world.globals);
  assert.equal(result.success, true);
  assert.deepEqual(world.created[0].addedTags, [world.childTag, world.tag]);
  assert.deepEqual(result.tags, ['SMOKE-child', 'SMOKE-164-Tag']);
  assert.equal(result.warnings, undefined);
});

test('tags: a name that matches only a dropped tag is not applied and no tag is created', () => {
  const world = tagWorld();
  const result = runScript('addTask.js',
    { name: 'SMOKE-task', tags: ['SMOKE-old', 'SMOKE-164-missing'] }, world.globals);
  assert.equal(result.success, true);
  assert.deepEqual(world.created[0].addedTags, []);
  assert.deepEqual(result.tags, []);
  assert.deepEqual(result.warnings, [
    'No active tag named "SMOKE-old" (a dropped tag has that name), so it wasn\'t applied',
    NO_TAG,
  ]);
  assert.deepEqual(world.globals.Tag.created, []);
});

test('tags: a path that resolves to nothing fails the add and creates no task', () => {
  const world = tagWorld();
  const result = runScript('addTask.js',
    { name: 'SMOKE-task', tags: ['SMOKE-parent > SMOKE-nothing'] }, world.globals);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Tag path not found: "SMOKE-parent > SMOKE-nothing"');
  assert.equal(world.created.length, 0);
  assert.deepEqual(world.globals.Tag.created, []);
});

test('a dueDate of 2026-13-45 fails the add and creates no task, rather than rolling forward (#164)', () => {
  const world = recordingWorld();
  const result = runScript('addTask.js', { name: 'SMOKE-task', dueDate: '2026-13-45' }, world.globals);
  assert.equal(result.success, false);
  assert.equal(result.error, 'dueDate "2026-13-45" is not a valid date; use YYYY-MM-DD or a full ISO date');
  assert.equal(world.created.length, 0);
});
