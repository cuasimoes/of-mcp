// Shared utilities for OmniJS scripts
// Inserted at the top of each script's IIFE at execution time, after the
// injected parameters (see executeOmniFocusScript in src/utils/scriptExecution.ts)

/**
 * Parse date strings as local time.
 * Fixes issue where "2026-02-04" would be interpreted as midnight UTC.
 *
 * Twin of the hardened TypeScript `parseLocalDate()` in `src/utils/dateUtils.ts`.
 * This OmniJS copy is intentionally separate (it is prepended into the OmniFocus
 * runtime and is not importable from TS). Unlike the TS version it does NOT reject
 * well-shaped-but-invalid dates (e.g. "2026-13-45" rolls forward) and would throw
 * on null — #133 tracks hardening + testing this side. Keep the two in sync.
 *
 * @param {string} dateStr - Date string in ISO format (YYYY-MM-DD or full ISO)
 * @returns {Date} - Date object in local timezone
 */
function parseLocalDate(dateStr) {
  const dateOnlyMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = parseInt(dateOnlyMatch[1], 10);
    const month = parseInt(dateOnlyMatch[2], 10) - 1;
    const day = parseInt(dateOnlyMatch[3], 10);
    return new Date(year, month, day);
  }
  return new Date(dateStr);
}

/**
 * Parse a date argument strictly, for the add tools, which check every date
 * before creating anything (#164). Returns null when the string names no real
 * date: a bare YYYY-MM-DD must be a real calendar day ("2026-13-45" and
 * "2026-02-29" are null, not rolled forward), and any other string must not
 * give an Invalid Date. Which other strings give a date is left to the
 * JavaScript engine OmniFocus runs, which needn't parse them as Node does.
 *
 * Mirrors the TypeScript `parseLocalDate()` in `src/utils/dateUtils.ts`.
 * `parseLocalDate()` above stays lenient for the other scripts; hardening it
 * is #133.
 *
 * @param {string} dateStr - YYYY-MM-DD (local midnight) or any other date string
 * @returns {Date|null} - The date, or null when it names no real date
 */
function parseDateStrict(dateStr) {
  if (!dateStr) return null;
  const bareDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (bareDate) {
    const year = parseInt(bareDate[1], 10);
    const month = parseInt(bareDate[2], 10) - 1;
    const day = parseInt(bareDate[3], 10);
    const date = new Date(year, month, day);
    // new Date(0..99, ...) maps to 1900..1999, so set the literal year
    if (year < 100) date.setFullYear(year);
    // new Date(y, m, d) rolls an impossible month or day forward, so a date
    // that doesn't round-trip names no real day
    if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
      return null;
    }
    return date;
  }
  const date = new Date(dateStr);
  return isNaN(date.getTime()) ? null : date;
}

/**
 * Build iCal RRULE string from repetition rule object.
 * Supports daily, weekly, monthly, and yearly frequencies with various options.
 * @param {Object} rule - Repetition rule configuration
 * @param {string} rule.frequency - 'daily', 'weekly', 'monthly', or 'yearly'
 * @param {number} [rule.interval] - Repeat every N periods (default: 1)
 * @param {number[]} [rule.daysOfWeek] - Days of week for weekly (0=Sun, 6=Sat)
 * @param {number} [rule.dayOfMonth] - Day of month for monthly (1-31)
 * @param {Object} [rule.weekdayOfMonth] - Weekday-of-month pattern for monthly
 * @param {number} rule.weekdayOfMonth.week - Week number (1-5 or -1 for last)
 * @param {number} rule.weekdayOfMonth.day - Day of week (0=Sun, 6=Sat)
 * @param {number} [rule.month] - Month for yearly (1-12)
 * @returns {string} - iCal RRULE string
 */
function buildRRule(rule) {
  let rrule = `FREQ=${rule.frequency.toUpperCase()}`;
  if (rule.interval && rule.interval > 1) {
    rrule += `;INTERVAL=${rule.interval}`;
  }
  if (rule.daysOfWeek && rule.daysOfWeek.length > 0) {
    const dayMap = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
    const days = rule.daysOfWeek.map(d => dayMap[d]).join(',');
    rrule += `;BYDAY=${days}`;
  }
  if (rule.weekdayOfMonth) {
    // Weekday-of-month pattern: e.g., first Monday, last Friday
    const dayMap = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
    const dayCode = dayMap[rule.weekdayOfMonth.day];
    rrule += `;BYDAY=${dayCode};BYSETPOS=${rule.weekdayOfMonth.week}`;
  } else if (rule.dayOfMonth) {
    rrule += `;BYMONTHDAY=${rule.dayOfMonth}`;
  }
  if (rule.month) {
    rrule += `;BYMONTH=${rule.month}`;
  }
  return rrule;
}

/**
 * Build the Task.RepetitionRule for an RRULE string and a repeatFrom value.
 * All four write paths (addTask, batchAddItems, editItem, batchEditItems) call
 * this, so they can't drift apart (#162).
 * - 'completion': (rrule, RepetitionMethod.DeferUntilDate), as before #162.
 * - 'due', or anything else including an omitted repeatFrom: a fixed schedule
 *   based on the due date. From OmniFocus 4.7 that is
 *   (rrule, null, RepetitionScheduleType.Regularly, AnchorDateKey.DueDate, false).
 *   `method` must be null there, because Omni Automation says passing it with
 *   a schedule type and anchor throws. The last argument is
 *   catchUpAutomatically: false is what the rules written before #162 read
 *   back as, and true would make a task completed late skip the occurrences
 *   it missed, which changes the schedule a caller asked for. Before 4.7,
 *   with no RepetitionScheduleType, it is (rrule, RepetitionMethod.Fixed), a
 *   deprecated form kept for backwards compatibility.
 * The DueDate repetition method is never used: OmniFocus stores it as "due
 * again after completion", so a deadline drifts each time it is completed.
 * @param {string} rruleString - iCal RRULE string, from buildRRule
 * @param {string} [repeatFrom] - 'due' (the default) or 'completion'
 * @returns {Task.RepetitionRule}
 */
function buildRepetitionRule(rruleString, repeatFrom) {
  if (repeatFrom === 'completion') {
    return new Task.RepetitionRule(rruleString, Task.RepetitionMethod.DeferUntilDate);
  }
  if (Task.RepetitionScheduleType) {
    return new Task.RepetitionRule(
      rruleString, null, Task.RepetitionScheduleType.Regularly, Task.AnchorDateKey.DueDate, false
    );
  }
  return new Task.RepetitionRule(rruleString, Task.RepetitionMethod.Fixed);
}

/**
 * Format a Date object to ISO string, safely handling null/undefined.
 * @param {Date|null|undefined} date - The date to format
 * @returns {string|null} - ISO string or null if date is falsy
 */
function formatDate(date) {
  if (!date) return null;
  return date.toISOString();
}

/**
 * Build a local YYYY-MM-DD date key from a Date.
 * Uses local year/month/date components — toISOString() would convert to UTC,
 * shifting the day for UTC+ users (see #114, #118).
 * @param {Date|null|undefined} date - The date to format
 * @returns {string|null} - Local date key (YYYY-MM-DD) or null if date is falsy
 */
function toLocalDateKey(date) {
  if (!date) return null;
  const d = new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Build the full ancestor path for a folder (e.g. "Work > Projects > Active").
 * Walks up the parent chain. Returns the folder's own name if it has no parent.
 * Throws if the chain can't be read, rather than returning the bare name: a
 * bare name makes a nested folder look top-level, so resolveFolderRef would
 * skip it without a trace. Callers that only display a path (listProjects.js,
 * getFolderByName.js) catch the error themselves.
 * @param {Folder} folder - An OmniFocus Folder object
 * @returns {string} - Full path with " > " separators
 */
function getFolderPath(folder) {
  // In OmniJS, folder.parent is falsy for root-level folders (verified via
  // osascript testing), so the loop naturally stops without hitting Database.
  const parts = [];
  let current = folder;
  while (current) {
    parts.unshift(current.name);
    current = current.parent || null;
  }
  return parts.join(' > ');
}

/**
 * Resolve a folder by plain name or " > "-separated path.
 * Case-insensitive. Only " > " with spaces separates segments; path segments
 * are trimmed, plain names are not, and a folder whose own name contains
 * " > " can't be matched by name (see #147). A path must match the folder's
 * whole chain from the top level: "Clients > Archive" does not match a folder
 * whose full path is "Work > Clients > Archive".
 * Collects every match so callers can fail closed on ambiguity rather than
 * silently taking the first (issue #132; the folder side of #112).
 * A path lookup reads the parent chain of every folder whose name matches the
 * last segment, and throws if one can't be read: skipping that folder could
 * hide a second match, or leave no match and send an edit tool to
 * create-on-miss.
 * @param {string} folderName - Folder name or " > "-separated path
 * @param {Array} allFolders - flattenedFolders array
 * @returns {{folder: Folder|null, matches: Array, ambiguous: boolean}}
 *   matches holds every matching folder (empty when none match); folder is
 *   set only when exactly one matches; ambiguous is true when two or more do.
 */
function resolveFolderRef(folderName, allFolders) {
  const nameLower = folderName.toLowerCase();
  const isPath = nameLower.indexOf(' > ') !== -1;
  const matches = [];

  if (isPath) {
    const pathLower = nameLower.split(' > ').map(function (s) { return s.trim(); });
    const leafName = pathLower[pathLower.length - 1];
    for (const folder of allFolders) {
      if (folder.name.toLowerCase() !== leafName) continue;
      // Walk up the parent chain and compare each segment
      const actualPath = getFolderPath(folder).toLowerCase().split(' > ');
      if (actualPath.length !== pathLower.length) continue;
      let match = true;
      for (let i = 0; i < pathLower.length; i++) {
        if (actualPath[i] !== pathLower[i]) { match = false; break; }
      }
      if (match) matches.push(folder);
    }
  } else {
    for (const folder of allFolders) {
      if (folder.name.toLowerCase() === nameLower) {
        matches.push(folder);
      }
    }
  }

  if (matches.length === 1) {
    return { folder: matches[0], matches: matches, ambiguous: false };
  }
  if (matches.length === 0) {
    return { folder: null, matches: [], ambiguous: false };
  }
  return { folder: null, matches: matches, ambiguous: true };
}

/**
 * Note a folder's dropped state for the ambiguity error: ", dropped" when the
 * folder itself is dropped, ", inside a dropped folder" when an ancestor is,
 * and "" when it is active. A project filed into either kind is effectively
 * dropped too, which is how #112 hid projects. The ancestor walk mirrors
 * isInDroppedFolder in listProjects.js.
 * @param {Folder} folder - An OmniFocus Folder object
 * @returns {string}
 */
function folderStateNote(folder) {
  // Read outside the try: a missing Folder global is a programming error and
  // must fail loudly. Only the folder's own reads below may fall back.
  const dropped = Folder.Status.Dropped;
  try {
    let current = folder;
    let isSelf = true;
    while (current) {
      if (current.status === dropped) {
        return isSelf ? ', dropped' : ', inside a dropped folder';
      }
      current = current.parent;
      isSelf = false;
    }
  } catch (e) {
    // The note is advice inside an error that is already being returned. If
    // a status or parent can't be read, print the candidate without a note
    // rather than lose the message.
  }
  return '';
}

/**
 * Build the user-facing error for an ambiguous folder name.
 * Kept here so every call site builds the one message. Lists each
 * candidate's full path and folderId, so a candidate that path syntax can't
 * select can still be chosen by ID: a top-level folder that shares its name
 * with a nested one, or either of two folders with the same full path.
 * After the ID a candidate may carry notes: "full path unreadable" when its
 * parent chain can't be read (its own name is shown instead of the path),
 * then "dropped" or "inside a dropped folder" from folderStateNote.
 * @param {string} folderName - The name the caller passed
 * @param {Array} matches - Folders that matched (length >= 2)
 * @param {string} idParam - The calling tool's folder-ID parameter, named in
 *   the advice: 'folderId', 'newFolderId' or 'parentFolderId'. Required: the
 *   MCP SDK drops unknown arguments, so naming the wrong one would be ignored.
 * @returns {string}
 */
function formatAmbiguousFolderError(folderName, matches, idParam) {
  const candidates = matches.map(function (f) {
    let path;
    let note = '';
    try {
      path = getFolderPath(f);
    } catch (e) {
      // resolveFolderRef's plain-name branch never reads the chain, so an
      // unreadable candidate can reach here. Its ID still identifies it.
      path = f.name;
      note = ', full path unreadable';
    }
    return '"' + path + '" (id: ' + f.id.primaryKey + note + folderStateNote(f) + ')';
  }).join(', ');
  return 'Folder name "' + folderName + '" is ambiguous - ' + matches.length +
    ' folders match: ' + candidates +
    '. Use the full "Parent > Child" path, or pass ' + idParam + '.';
}

/**
 * The project statuses the duplicate project-name rule knows, paired with
 * the word list_projects uses for each (#149). Read here rather than when
 * this file loads, and outside any try by every caller, so a missing
 * Project global fails loudly and only on the path that needs it.
 * @returns {Array} [statusValue, word] pairs
 */
function projectStatusWords() {
  return [
    [Project.Status.Active, 'Active'],
    [Project.Status.OnHold, 'OnHold'],
    [Project.Status.Done, 'Completed'],
    [Project.Status.Dropped, 'Dropped'],
  ];
}

/**
 * Read what the duplicate project-name rule needs from one project (#149).
 * Never throws: a read that fails is reported, so the resolver can fail
 * closed and the error can mark the candidate.
 * @param {Project} project - An OmniFocus Project
 * @param {Array} statusWords - From projectStatusWords()
 * @param {*} droppedFolder - Folder.Status.Dropped
 * @returns {{status: string|null, chainReadable: boolean, inDroppedFolder: boolean, folderPath: string|null}}
 *   status is the project's own status word, or null when it can't be read
 *   or is none of the four. chainReadable is false when the folders above it
 *   can't all be read. inDroppedFolder is true when a dropped folder was
 *   found above it, even if the chain then failed. folderPath is the folders
 *   above it joined with " > ", or null at the top level or when the chain
 *   can't be read.
 */
function describeProjectCandidate(project, statusWords, droppedFolder) {
  let status = null;
  try {
    const value = project.status;
    for (const pair of statusWords) {
      if (value === pair[0]) { status = pair[1]; break; }
    }
  } catch (e) {
    // Left null: an unreadable status fails the lookup closed.
  }
  const names = [];
  let chainReadable = true;
  let inDroppedFolder = false;
  try {
    // The ancestor walk mirrors isInDroppedFolder in listProjects.js.
    let current = project.parentFolder;
    while (current) {
      if (current.status === droppedFolder) inDroppedFolder = true;
      names.unshift(current.name);
      current = current.parent;
    }
  } catch (e) {
    chainReadable = false;
  }
  return {
    status: status,
    chainReadable: chainReadable,
    inDroppedFolder: inDroppedFolder,
    folderPath: chainReadable && names.length > 0 ? names.join(' > ') : null
  };
}

/**
 * Resolve a project by name, applying the duplicate project-name rule (#149):
 * 1. A name matching exactly one project resolves to it, whatever its status.
 * 2. When two or more match, the single live one is used: status Active or
 *    OnHold, with no dropped folder above it. Completed and Dropped projects,
 *    and projects inside a dropped folder, are skipped.
 * 3. Otherwise (none live, or two or more) it fails closed. So does any
 *    candidate whose status or folder chain can't be read, even if another
 *    is live, because skipping it could pick the wrong project.
 * Names compare case-insensitively and are not trimmed. Status and folders
 * are read only when two or more match, so a unique name costs what it did.
 * Mirrors resolveFolderRef.
 * @param {string} projectName - The name the caller passed
 * @param {Array} projects - flattenedProjects, or any list holding every
 *   project of that name (the batch scripts pass a per-name list)
 * @returns {{project: Project|null, matches: Array, ambiguous: boolean}}
 *   matches holds every project whose name matches, in the order given;
 *   project is set when rule 1 or 2 picks one; ambiguous is true when two or
 *   more match and none is picked.
 */
function resolveProjectRef(projectName, projects) {
  const nameLower = projectName.toLowerCase();
  const matches = [];
  for (const project of projects) {
    if (project.name.toLowerCase() === nameLower) {
      matches.push(project);
    }
  }

  if (matches.length === 0) {
    return { project: null, matches: [], ambiguous: false };
  }
  if (matches.length === 1) {
    return { project: matches[0], matches: matches, ambiguous: false };
  }

  // Read outside any try: a missing global is a programming error and must
  // fail loudly, as in folderStateNote.
  const statusWords = projectStatusWords();
  const droppedFolder = Folder.Status.Dropped;
  const live = [];
  for (const project of matches) {
    const candidate = describeProjectCandidate(project, statusWords, droppedFolder);
    if (candidate.status === null || !candidate.chainReadable) {
      return { project: null, matches: matches, ambiguous: true };
    }
    if ((candidate.status === 'Active' || candidate.status === 'OnHold') && !candidate.inDroppedFolder) {
      live.push(project);
    }
  }
  if (live.length === 1) {
    return { project: live[0], matches: matches, ambiguous: false };
  }
  return { project: null, matches: matches, ambiguous: true };
}

/**
 * A project's own status word ('Active', 'OnHold', 'Completed' or 'Dropped'),
 * or null when it can't be read. The removal tools report it when they
 * remove a project by a name two or more projects share (#149).
 * @param {Project} project - An OmniFocus Project
 * @returns {string|null}
 */
function projectStatusWord(project) {
  return describeProjectCandidate(project, projectStatusWords(), Folder.Status.Dropped).status;
}

/**
 * Build the user-facing error for an ambiguous project name (#149).
 * Kept here so every lookup builds the one message. Each candidate is its
 * folder path and name joined with " > " (just its name at the top level),
 * then its ID and own status word. After the status come, in this order:
 * "folder path unreadable" when its folder chain can't be read (its own name
 * is then shown instead of the path), and "inside a dropped folder" when a
 * dropped folder was found above it. An unreadable status shows as "status
 * unreadable".
 * @param {string} projectName - The name the caller passed, quoted as given
 * @param {Array} matches - Projects that matched (length >= 2)
 * @param {string} idParam - The calling tool's project-ID parameter, named
 *   in the advice. Required: the MCP SDK drops unknown arguments, so naming
 *   the wrong one would be ignored.
 * @returns {string}
 */
function formatAmbiguousProjectError(projectName, matches, idParam) {
  const statusWords = projectStatusWords();
  const droppedFolder = Folder.Status.Dropped;
  const candidates = matches.map(function (p) {
    const candidate = describeProjectCandidate(p, statusWords, droppedFolder);
    const shown = candidate.folderPath ? candidate.folderPath + ' > ' + p.name : p.name;
    let notes = candidate.status || 'status unreadable';
    if (!candidate.chainReadable) notes += ', folder path unreadable';
    if (candidate.inDroppedFolder) notes += ', inside a dropped folder';
    return '"' + shown + '" (id: ' + p.id.primaryKey + ', ' + notes + ')';
  }).join(', ');
  return 'Project name "' + projectName + '" is ambiguous - ' + matches.length +
    ' projects match, and a name only resolves when exactly one is active or on hold outside a dropped folder: ' +
    candidates + '. Pass ' + idParam + '.';
}

/**
 * Build the full ancestor path for a tag (e.g. "Work > Errands").
 * @param {Tag} tag - An OmniFocus Tag object
 * @returns {string} - Full path with " > " separators
 */
function getTagPath(tag) {
  try {
    const parts = [];
    let current = tag;
    while (current) {
      parts.unshift(current.name);
      current = current.parent || null;
    }
    return parts.join(' > ');
  } catch (e) {
    return tag.name;
  }
}

/**
 * OmniFocus identifiers are 11 URL-safe base64 characters, but so is an ordinary
 * word like "Photography". A miss is only treated as a failed ID lookup when the
 * string also carries a digit, "_", "-", or an uppercase letter past the first
 * character; an all-letters, capitalised-only string is a name to create.
 * (A real ID made of lowercase letters only would be mistaken for a name — rare.)
 */
function looksLikeTagId(ref) {
  return /^[A-Za-z0-9_-]{11}$/.test(ref) && /[0-9_-]|^.+[A-Z]/.test(ref);
}

/**
 * Plan step of tag resolution: pure, creates nothing.
 *
 * Each entry is tried, in order, as an exact tag ID, a "Parent > Child" path walked
 * from the top level, then a plain name. Names and paths only match tags that are
 * effectively active (case-insensitive) — `effectiveActive`, not `active`, because a
 * child of a dropped parent still reports `active` (#5). IDs match any tag. An
 * ID-shaped string or a path that fails to resolve is an error rather than a new
 * literal tag (#7); so is an empty entry. Plain names that match nothing become
 * `{createName}` entries when `createIfMissing` is set (the edit tools). Without it
 * (the add tools, which never create tags) such a name is left out and named in a
 * warning instead, so the item is added without it (upstream v3.0.1, their #164).
 *
 * @param {string[]} refs
 * @param {boolean} createIfMissing
 * @returns {{entries: Array<{tag?: Tag, createName?: string, droppedCollision?: boolean}>, errors: string[], warnings: string[]}}
 */
function planTagRefs(refs, createIfMissing) {
  const entries = [];
  const errors = [];
  const warnings = [];

  for (const rawRef of refs) {
    const ref = String(rawRef == null ? '' : rawRef).trim();
    if (!ref) {
      errors.push('Empty tag reference');
      continue;
    }

    let tag = null;
    try { tag = Tag.byIdentifier(ref); } catch (e) { tag = null; }
    if (tag) {
      entries.push({ tag: tag });
      continue;
    }

    if (ref.indexOf(' > ') !== -1) {
      const segments = ref.split(' > ').map(function(s) { return s.trim().toLowerCase(); });
      let level = flattenedTags.filter(function(t) { return !t.parent; });
      for (const segment of segments) {
        const matches = level.filter(function(t) { return t.effectiveActive && t.name.toLowerCase() === segment; });
        tag = matches.length > 0 ? matches[0] : null;
        if (!tag) break;
        if (matches.length > 1) {
          warnings.push(`Tag path "${ref}" is ambiguous at "${segment}" (${matches.map(getTagPath).join('; ')}); used "${getTagPath(tag)}". Pass a tag ID to disambiguate.`);
        }
        level = tag.children;
      }
      if (tag) {
        entries.push({ tag: tag });
      } else {
        errors.push(`Tag path not found: "${ref}"`);
      }
      continue;
    }

    const nameLower = ref.toLowerCase();
    const activeMatches = [];
    let droppedMatch = false;
    for (const t of flattenedTags) {
      if (t.name.toLowerCase() !== nameLower) continue;
      if (t.effectiveActive) activeMatches.push(t); else droppedMatch = true;
    }
    if (activeMatches.length > 0) {
      if (activeMatches.length > 1) {
        warnings.push(`Tag name "${ref}" is ambiguous (${activeMatches.map(getTagPath).join('; ')}); used "${getTagPath(activeMatches[0])}". Pass a tag ID or "Parent > Child" path to disambiguate.`);
      }
      entries.push({ tag: activeMatches[0] });
    } else if (looksLikeTagId(ref)) {
      errors.push(`Tag not found with ID or name "${ref}"`);
    } else if (createIfMissing) {
      entries.push({ createName: ref, droppedCollision: droppedMatch });
    } else {
      warnings.push(droppedMatch
        ? `No active tag named "${ref}" (a dropped tag has that name), so it wasn't applied`
        : `No tag named "${ref}", so it wasn't applied`);
    }
  }

  return { entries: entries, errors: errors, warnings: warnings };
}

/**
 * Materialize step: turn plan entries into Tag objects, creating the missing ones.
 * `createdByName` is shared across calls so the same name is never created twice.
 * Every creation is reported in `warnings` so auto-creation is visible to the caller.
 * @returns {Tag[]}
 */
function materializeTagPlan(entries, createdByName, warnings) {
  return entries.map(function(entry) {
    if (entry.tag) return entry.tag;
    const key = entry.createName.toLowerCase();
    if (!createdByName.has(key)) {
      createdByName.set(key, new Tag(entry.createName));
      warnings.push(entry.droppedCollision
        ? `Created new tag "${entry.createName}" (an existing tag with that name is dropped and was not reused).`
        : `Created new tag "${entry.createName}".`);
    }
    return createdByName.get(key);
  });
}

/**
 * Resolve tag references for write paths (`tags` on add, addTags/replaceTags).
 * Plan first, then create — nothing is created when any entry fails to resolve,
 * so a bad entry never leaves half the tags behind. Without `createIfMissing`
 * nothing is ever created, so the call only reads.
 *
 * @param {string[]} refs - Tag IDs, paths, or names
 * @param {{createIfMissing?: boolean}} [options]
 * @returns {{tags: Tag[], errors: string[], warnings: string[]}} - `tags` is empty when `errors` is non-empty
 */
function resolveTagRefs(refs, options) {
  const plan = planTagRefs(refs, !!(options && options.createIfMissing));
  if (plan.errors.length > 0) {
    return { tags: [], errors: plan.errors, warnings: plan.warnings };
  }
  const tags = materializeTagPlan(plan.entries, new Map(), plan.warnings);
  return { tags: tags, errors: plan.errors, warnings: plan.warnings };
}

/**
 * Resolve references for removal against the item's OWN tags: ID, then path, then
 * name, any status — so a dropped tag that #5 already attached can be removed by
 * name. Every own tag matching the reference is returned (two same-named tags on
 * one item both go). A reference matching nothing on the item is a warning, never
 * an error, and contributes no tag.
 *
 * @param {string[]} refs
 * @param {Task|Project} item
 * @returns {{tags: Tag[], errors: string[], warnings: string[]}}
 */
function resolveTagRefsOnItem(refs, item) {
  const tags = [];
  const errors = [];
  const warnings = [];
  const own = item.tags;

  for (const rawRef of refs) {
    const ref = String(rawRef == null ? '' : rawRef).trim();
    if (!ref) {
      errors.push('Empty tag reference');
      continue;
    }
    const refLower = ref.toLowerCase();
    let matches = own.filter(function(t) { return t.id.primaryKey === ref; });
    if (matches.length === 0 && ref.indexOf(' > ') !== -1) {
      matches = own.filter(function(t) { return getTagPath(t).toLowerCase() === refLower; });
    }
    if (matches.length === 0) {
      matches = own.filter(function(t) { return t.name.toLowerCase() === refLower; });
    }
    if (matches.length === 0) {
      warnings.push(`Tag "${ref}" is not on this item; nothing removed.`);
      continue;
    }
    matches.forEach(function(t) { tags.push(t); });
  }

  return { tags: tags, errors: errors, warnings: warnings };
}

/**
 * Map of OmniFocus Task.Status enum values to human-readable strings.
 * Used for serializing task status in JSON responses.
 */
const taskStatusMap = {
  [Task.Status.Available]: "Available",
  [Task.Status.Blocked]: "Blocked",
  [Task.Status.Completed]: "Completed",
  [Task.Status.Dropped]: "Dropped",
  [Task.Status.DueSoon]: "DueSoon",
  [Task.Status.Next]: "Next",
  [Task.Status.Overdue]: "Overdue"
};
