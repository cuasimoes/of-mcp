// OmniJS script to add multiple items in a single execution
// This provides true batching - all adds happen in one OmniFocus session
// Note: parseDateStrict, buildRRule, buildRepetitionRule, resolveFolderRef, formatAmbiguousFolderError, resolveProjectRef, formatAmbiguousProjectError and resolveTagRefs are provided by sharedUtils.js
(() => {
  try {
    const args = typeof injectedArgs !== 'undefined' ? injectedArgs : {};
    const items = args.items || [];

    if (!items || items.length === 0) {
      return JSON.stringify({
        success: false,
        error: "No items provided"
      });
    }

    // Lazy-load lookup Maps only when needed
    let projectsByName = null;
    let projectsById = null;
    let tasksByName = null;
    let tasksById = null;
    let cachedFolders = null;
    let foldersById = null;

    // Every project of each lower-cased name, so resolveProjectRef can apply
    // the duplicate-name rule (#149)
    function getProjectsByName() {
      if (!projectsByName) {
        projectsByName = new Map();
        flattenedProjects.forEach(p => {
          const key = p.name.toLowerCase();
          const sameName = projectsByName.get(key);
          if (sameName) {
            sameName.push(p);
          } else {
            projectsByName.set(key, [p]);
          }
        });
      }
      return projectsByName;
    }

    function getProjectsById() {
      if (!projectsById) {
        projectsById = new Map();
        flattenedProjects.forEach(p => projectsById.set(p.id.primaryKey, p));
      }
      return projectsById;
    }

    function getTasksById() {
      if (!tasksById) {
        tasksById = new Map();
        flattenedTasks.forEach(t => tasksById.set(t.id.primaryKey, t));
      }
      return tasksById;
    }

    function getTasksByName() {
      if (!tasksByName) {
        tasksByName = new Map();
        flattenedTasks.forEach(t => {
          if (!tasksByName.has(t.name.toLowerCase())) {
            tasksByName.set(t.name.toLowerCase(), t);
          }
        });
      }
      return tasksByName;
    }

    function getAllFolders() {
      if (!cachedFolders) {
        cachedFolders = flattenedFolders;
      }
      return cachedFolders;
    }

    function getFoldersById() {
      if (!foldersById) {
        foldersById = new Map();
        flattenedFolders.forEach(f => foldersById.set(f.id.primaryKey, f));
      }
      return foldersById;
    }

    // Parse an item's date arguments before it is created (#164). Returns
    // { dates }, keyed by argument, or { error } for the first argument, in
    // the order given, that names no real date, so that item alone fails with
    // nothing created.
    function parseItemDates(item, argumentNames) {
      const dates = {};
      for (const argument of argumentNames) {
        const value = item[argument] || null;
        if (!value) continue;
        const date = parseDateStrict(value);
        if (!date) {
          return { error: `${argument} "${value}" is not a valid date; use YYYY-MM-DD or a full ISO date` };
        }
        dates[argument] = date;
      }
      return { dates: dates };
    }

    // Resolve an item's tags before it is created, reading only: each entry
    // as a tag ID, a "Parent > Child" path or an active tag's name (#5, #7,
    // #11). Returns null after pushing a failure result when an ID or path
    // resolves to nothing, so that item alone fails with nothing created. A
    // name that matches no active tag is never created: it is left off the
    // item and named in a warning (upstream #164).
    function resolveItemTags(tagNames, itemName, itemType) {
      if (!tagNames || tagNames.length === 0) return { tags: [], errors: [], warnings: [] };
      const tagResolution = resolveTagRefs(tagNames, { createIfMissing: false });
      if (tagResolution.errors.length > 0) {
        results.push({
          success: false,
          type: itemType,
          name: itemName,
          error: tagResolution.errors.join('; ')
        });
        return null;
      }
      return tagResolution;
    }

    // Once an item exists, nothing may fail it: a caller told it failed
    // retries it and duplicates it (#154). So each write has its own guard,
    // and one that throws is skipped and named in the item's warnings (#164).
    function attempt(warnings, argument, write) {
      try {
        write();
      } catch (error) {
        warnings.push(`Could not set ${argument}: ${error}`);
      }
    }

    // Add each resolved tag to a new item, once however many entries
    // resolved to it, each with its own guard. Resolution warnings (a name
    // that matched no tag, an ambiguous name) come first; a tag that can't be
    // added is named in a warning too.
    function applyTags(newItem, tagResolution, warnings) {
      warnings.push(...tagResolution.warnings);
      const appliedTagIds = new Set();
      for (const tag of tagResolution.tags) {
        const tagId = tag.id.primaryKey;
        if (appliedTagIds.has(tagId)) continue;
        appliedTagIds.add(tagId);
        try {
          newItem.addTag(tag);
        } catch (tagError) {
          warnings.push(`Could not add tag "${tag.name}": ${tagError}`);
        }
      }
    }

    // Where a new task landed, read back from the task as addTask.js does
    // (upstream #157), so its line names where OmniFocus put it. Guarded,
    // because the task exists: on a throw the line has no location, unless
    // the move under its parent failed, which left it in the inbox.
    function readTaskLocation(newTask, moveFailed) {
      try {
        const parent = newTask.parent;
        if (parent && !parent.project) {
          // A real parent task. A task at a project's top level has the
          // project's root task as its parent, and that one has .project set.
          return { type: 'parentTask', name: parent.name, id: parent.id.primaryKey };
        }
        const project = newTask.containingProject;
        return project
          ? { type: 'project', name: project.name, id: project.id.primaryKey }
          : { type: 'inbox' };
      } catch (locationError) {
        return moveFailed ? { type: 'inbox' } : undefined;
      }
    }

    // A new item's ID, or undefined when it can't be read: the item exists,
    // so the read mustn't fail it, and the reply says the ID isn't available.
    function readId(newItem) {
      try {
        return newItem.id.primaryKey;
      } catch (idError) {
        return undefined;
      }
    }

    // A new item's name, or the name asked for when it can't be read.
    function readName(newItem, fallback) {
      try {
        return newItem.name;
      } catch (nameError) {
        return fallback;
      }
    }

    const results = [];

    // Track created items by tempId for intra-batch parent references
    const tempIdMap = new Map();

    // Sort items: those without parentTempId first, then those with parentTempId
    // This ensures parents are created before children within the batch
    const sortedItems = [...items].sort((a, b) => {
      const aHasParentTemp = a.parentTempId ? 1 : 0;
      const bHasParentTemp = b.parentTempId ? 1 : 0;
      return aHasParentTemp - bHasParentTemp;
    });

    // Process each item
    for (const item of sortedItems) {
      try {
        const itemType = item.type || 'task';
        const itemName = item.name;

        if (!itemName) {
          results.push({
            success: false,
            type: itemType,
            error: "Item name is required"
          });
          continue;
        }

        if (itemType === 'task') {
          // Add task
          const taskNote = item.note || null;
          const flagged = item.flagged || false;
          const estimatedMinutes = item.estimatedMinutes || null;
          const tagNames = item.tags || [];
          const projectName = item.projectName || null;
          const projectId = item.projectId || null;
          const parentTaskId = item.parentTaskId || null;
          const parentTaskName = item.parentTaskName || null;
          const parentTempId = item.parentTempId || null;
          const repetitionRule = item.repetitionRule || null;

          // Determine container (only load collections if needed)
          let container = null;
          let containerType = 'inbox';

          // Check parentTempId first (intra-batch reference)
          if (parentTempId) {
            container = tempIdMap.get(parentTempId);
            if (container) {
              // Check if it's a Project or a Task
              if (container.constructor && container.constructor.name === 'Project') {
                containerType = 'project';
              } else {
                containerType = 'parentTask';
              }
            } else {
              results.push({
                success: false,
                type: itemType,
                name: itemName,
                error: `Parent item with tempId "${parentTempId}" not found in batch. Ensure the parent item is defined before the child.`
              });
              continue;
            }
          } else if (parentTaskId) {
            container = Task.byIdentifier(parentTaskId);
            if (container) {
              containerType = 'parentTask';
            } else {
              results.push({
                success: false,
                type: itemType,
                name: itemName,
                error: `Parent task not found with ID: ${parentTaskId}`
              });
              continue;
            }
          } else if (parentTaskName) {
            container = getTasksByName().get(parentTaskName.toLowerCase());
            if (container) {
              containerType = 'parentTask';
            } else {
              results.push({
                success: false,
                type: itemType,
                name: itemName,
                error: `Parent task not found: ${parentTaskName}`
              });
              continue;
            }
          } else if (projectId || projectName) {
            // Try ID first, then name
            if (projectId) {
              container = getProjectsById().get(projectId);
            }
            if (!container && projectName) {
              const ref = resolveProjectRef(projectName, getProjectsByName().get(projectName.toLowerCase()) || []);
              if (ref.ambiguous) {
                results.push({
                  success: false,
                  type: itemType,
                  name: itemName,
                  error: formatAmbiguousProjectError(projectName, ref.matches, 'projectId')
                });
                continue;
              }
              container = ref.project;
            }
            if (container) {
              containerType = 'project';
            } else {
              const searchRef = projectId ? `ID "${projectId}"` : `name "${projectName}"`;
              results.push({
                success: false,
                type: itemType,
                name: itemName,
                error: `Project not found with ${searchRef}`
              });
              continue;
            }
          }

          // Check every date and look the tags up before the task is created,
          // so a date that names no real date fails this item alone, with
          // nothing created (#164)
          const parsedDates = parseItemDates(item, ['dueDate', 'deferDate', 'plannedDate']);
          if (parsedDates.error) {
            results.push({
              success: false,
              type: itemType,
              name: itemName,
              error: parsedDates.error
            });
            continue;
          }
          const dates = parsedDates.dates;
          const taskTags = resolveItemTags(tagNames, itemName, itemType);
          if (!taskTags) continue;

          // Create the task. A subtask is created in the inbox and then moved
          // under its parent, below.
          let newTask;
          if (containerType === 'inbox') {
            newTask = new Task(itemName, inbox.ending);
          } else if (containerType === 'parentTask') {
            newTask = new Task(itemName, inbox.ending);
          } else if (containerType === 'project') {
            newTask = new Task(itemName, container.ending);
          }

          // Store in tempIdMap for intra-batch references, first, so the
          // task's children are created under it whatever fails below
          if (item.tempId) {
            tempIdMap.set(item.tempId, newTask);
          }

          // The task exists: each write below has its own guard (#164)
          const warnings = [];
          let moveFailed = false;
          if (containerType === 'parentTask') {
            try {
              moveTasks([newTask], container);
            } catch (moveError) {
              moveFailed = true;
              warnings.push(`Could not move the task under its parent task, so it is in the inbox: ${moveError}`);
            }
          }
          if (taskNote) attempt(warnings, 'note', () => { newTask.note = taskNote; });
          if (dates.dueDate) attempt(warnings, 'dueDate', () => { newTask.dueDate = dates.dueDate; });
          if (dates.deferDate) attempt(warnings, 'deferDate', () => { newTask.deferDate = dates.deferDate; });
          if (dates.plannedDate) attempt(warnings, 'plannedDate', () => { newTask.plannedDate = dates.plannedDate; });
          if (flagged) attempt(warnings, 'flagged', () => { newTask.flagged = true; });
          if (estimatedMinutes) attempt(warnings, 'estimatedMinutes', () => { newTask.estimatedMinutes = estimatedMinutes; });
          applyTags(newTask, taskTags, warnings);

          // A rule that can't be built or set leaves the task created and not
          // repeating
          if (repetitionRule && repetitionRule.frequency) {
            try {
              const rruleString = buildRRule(repetitionRule);
              newTask.repetitionRule = buildRepetitionRule(rruleString, repetitionRule.repeatFrom);
            } catch (repError) {
              warnings.push(`Could not set repetition rule: ${repError}`);
            }
          }

          const taskResult = {
            success: true,
            type: 'task',
            id: readId(newTask),
            name: readName(newTask, itemName)
          };
          const location = readTaskLocation(newTask, moveFailed);
          if (location) {
            taskResult.location = location;
          }
          if (item.tempId) {
            taskResult.tempId = item.tempId;
          }
          if (warnings.length > 0) {
            taskResult.warnings = warnings;
          }
          results.push(taskResult);

        } else if (itemType === 'project') {
          // Add project
          const projectNote = item.note || null;
          const flagged = item.flagged || false;
          const estimatedMinutes = item.estimatedMinutes || null;
          const tagNames = item.tags || [];
          const folderName = item.folderName || null;
          const folderId = item.folderId || null;
          const sequential = item.sequential || false;

          // Determine container folder (only load if needed) - ID takes priority
          let container = null;
          if (folderId || folderName) {
            if (folderId) {
              container = getFoldersById().get(folderId);
            }
            if (!container && folderName) {
              const ref = resolveFolderRef(folderName, getAllFolders());
              if (ref.ambiguous) {
                results.push({
                  success: false,
                  type: itemType,
                  name: itemName,
                  error: formatAmbiguousFolderError(folderName, ref.matches, 'folderId')
                });
                continue;
              }
              container = ref.folder;
            }
            if (!container) {
              const searchRef = folderId ? `ID "${folderId}"` : `name "${folderName}"`;
              results.push({
                success: false,
                type: itemType,
                name: itemName,
                error: `Folder not found with ${searchRef}`
              });
              continue;
            }
          }

          // Check every date and look the tags up before the project is
          // created, so a date that names no real date fails this item alone,
          // with nothing created (#164)
          const parsedDates = parseItemDates(item, ['dueDate', 'deferDate']);
          if (parsedDates.error) {
            results.push({
              success: false,
              type: itemType,
              name: itemName,
              error: parsedDates.error
            });
            continue;
          }
          const dates = parsedDates.dates;
          const projectTags = resolveItemTags(tagNames, itemName, itemType);
          if (!projectTags) continue;

          // Create the project
          let newProject;
          if (container) {
            newProject = new Project(itemName, container);
          } else {
            newProject = new Project(itemName);
          }

          // Store in tempIdMap for intra-batch references (tasks can reference
          // project), first, so its tasks are created in it whatever fails below
          if (item.tempId) {
            tempIdMap.set(item.tempId, newProject);
          }

          // The project exists: each write below has its own guard (#164)
          const warnings = [];
          if (projectNote) attempt(warnings, 'note', () => { newProject.note = projectNote; });
          if (dates.dueDate) attempt(warnings, 'dueDate', () => { newProject.dueDate = dates.dueDate; });
          if (dates.deferDate) attempt(warnings, 'deferDate', () => { newProject.deferDate = dates.deferDate; });
          if (flagged) attempt(warnings, 'flagged', () => { newProject.flagged = true; });
          if (estimatedMinutes) attempt(warnings, 'estimatedMinutes', () => { newProject.estimatedMinutes = estimatedMinutes; });
          attempt(warnings, 'sequential', () => { newProject.sequential = sequential; });
          applyTags(newProject, projectTags, warnings);

          const projectResult = {
            success: true,
            type: 'project',
            id: readId(newProject),
            name: readName(newProject, itemName)
          };
          if (item.tempId) {
            projectResult.tempId = item.tempId;
          }
          if (warnings.length > 0) {
            projectResult.warnings = warnings;
          }
          results.push(projectResult);

        } else {
          results.push({
            success: false,
            type: itemType,
            name: itemName,
            error: `Invalid item type: ${itemType}`
          });
        }

      } catch (itemError) {
        // itemType is scoped to the try block, so re-derive it from the raw item
        results.push({
          success: false,
          type: item.type || 'task',
          name: item.name,
          error: `Error processing item: ${itemError}`
        });
      }
    }

    const successCount = results.filter(r => r.success).length;
    const failureCount = results.filter(r => !r.success).length;

    return JSON.stringify({
      success: successCount > 0,
      successCount: successCount,
      failureCount: failureCount,
      results: results
    });

  } catch (error) {
    return JSON.stringify({
      success: false,
      error: `Error in batch add: ${error}`
    });
  }
})();
