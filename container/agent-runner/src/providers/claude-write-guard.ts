import fs from 'fs';
import path from 'path';

/**
 * File-write built-ins and the tool_input key that carries the target path.
 * Checked in PreToolUse for agents without `shell`: without Bash, these are
 * the only built-in tools that can write to disk, so confining them to normal
 * workspace files stops a prompt-injected agent from planting executable
 * configs, hooks, skills, or standing instructions.
 */
const FILE_WRITE_PATH_KEYS: Readonly<Record<string, string>> = {
  Write: 'file_path',
  Edit: 'file_path',
  NotebookEdit: 'notebook_path',
};

/** Top-level directories under `/workspace/agent` owned by the host or runtime. */
const RESERVED_TOP_LEVEL_DIRS: ReadonlySet<string> = new Set(['plugins', 'plugin-data', 'conversations']);

/**
 * Filenames (case-insensitive) that are host/runtime-owned or interpreted as
 * executable/instruction configuration by Claude Code, Bun, or Node.
 */
const RESERVED_FILENAMES: ReadonlySet<string> = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'instructions.prepend.md',
  'container.json',
  'bunfig.toml',
  'package.json',
  'tsconfig.json',
  'jsconfig.json',
]);

export interface RestrictedWriteDecision {
  allowed: boolean;
  reason?: string;
}

export function isFileWriteBuiltinTool(toolName: string): boolean {
  return Object.prototype.hasOwnProperty.call(FILE_WRITE_PATH_KEYS, toolName);
}

/**
 * Validate a file-write tool call for a shell-free agent.
 *
 * Allowlist policy: writes are allowed ONLY to non-hidden, non-reserved paths
 * inside `workspaceRoot` (`/workspace/agent`). Both the lexical path and the
 * realpath of the deepest existing ancestor are checked, symlinks anywhere
 * along the target or workspace-internal ancestors are refused, and any
 * malformed input or unexpected filesystem error fails closed.
 */
export function checkRestrictedWritePath(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  workspaceRoot: string,
): RestrictedWriteDecision {
  const pathKey = FILE_WRITE_PATH_KEYS[toolName];
  if (!pathKey) return { allowed: true };

  if (!toolInput || typeof toolInput !== 'object') {
    return deny(`Missing input for '${toolName}'.`);
  }
  const rawPath = toolInput[pathKey];
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    return deny(`Invalid '${pathKey}' for '${toolName}'.`);
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(workspaceRoot);
  } catch {
    return deny('Workspace root cannot be resolved; refusing write.');
  }
  const resolvedRoot = path.resolve(workspaceRoot);

  // Relative paths resolve against workspaceRoot; absolute paths are normalized.
  const lexicalTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedRoot, rawPath);
  const lexical = relativeWithinRoot(lexicalTarget, resolvedRoot, canonicalRoot);
  if (!lexical) {
    return deny(`Writing outside the agent workspace is not allowed ('${rawPath}').`);
  }

  const lexicalError = validateSegments(lexical.relative);
  if (lexicalError) return deny(lexicalError);

  // Walk from the target up to the matched workspace root to find the deepest
  // existing path, refusing any symlink at or below the workspace root and
  // failing closed on unexpected filesystem errors (EACCES, ELOOP, etc.).
  const missingTail: string[] = [];
  let current = lexicalTarget;
  let deepestExisting: string | undefined;

  while (true) {
    const atRoot = current === lexical.matchedRoot || current === resolvedRoot || current === canonicalRoot;
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (atRoot) return deny('Workspace root does not exist; refusing write.');
        missingTail.push(path.basename(current));
        const parent = path.dirname(current);
        if (parent === current) return deny('Path cannot be resolved within the agent workspace.');
        current = parent;
        continue;
      }
      return deny(`Cannot inspect write target safely (${code ?? 'error'}).`);
    }

    if (!atRoot && stat.isSymbolicLink()) {
      return deny('Writing through symlinks is not allowed for this agent.');
    }
    deepestExisting = current;
    break;
  }

  let ancestorReal: string;
  try {
    ancestorReal = fs.realpathSync(deepestExisting);
  } catch {
    return deny('Cannot resolve target path safely; refusing write.');
  }

  // Also check every existing workspace-internal directory strictly below the
  // matched root for symlinks (covers paths where deepestExisting is a normal
  // file/dir inside a symlinked workspace subdirectory).
  if (
    deepestExisting !== lexical.matchedRoot &&
    deepestExisting !== resolvedRoot &&
    deepestExisting !== canonicalRoot
  ) {
    let ancestorCheck = path.dirname(deepestExisting);
    while (
      ancestorCheck !== lexical.matchedRoot &&
      ancestorCheck !== resolvedRoot &&
      ancestorCheck !== canonicalRoot &&
      ancestorCheck !== path.dirname(ancestorCheck)
    ) {
      try {
        if (fs.lstatSync(ancestorCheck).isSymbolicLink()) {
          return deny('Writing through symlinked directories is not allowed for this agent.');
        }
      } catch {
        return deny('Cannot verify parent directory safety; refusing write.');
      }
      ancestorCheck = path.dirname(ancestorCheck);
    }
  }

  const realTarget = missingTail.length > 0 ? path.join(ancestorReal, ...missingTail.reverse()) : ancestorReal;
  const realRelative = path.relative(canonicalRoot, realTarget);
  if (!isStrictlyInside(realRelative)) {
    return deny('Resolved write target escapes the agent workspace.');
  }

  const realError = validateSegments(realRelative);
  if (realError) return deny(realError);

  return { allowed: true };
}

function relativeWithinRoot(
  target: string,
  resolvedRoot: string,
  canonicalRoot: string,
): { relative: string; matchedRoot: string } | null {
  const fromResolved = path.relative(resolvedRoot, target);
  if (isStrictlyInside(fromResolved)) return { relative: fromResolved, matchedRoot: resolvedRoot };
  if (canonicalRoot !== resolvedRoot) {
    const fromCanonical = path.relative(canonicalRoot, target);
    if (isStrictlyInside(fromCanonical)) return { relative: fromCanonical, matchedRoot: canonicalRoot };
  }
  return null;
}

function isStrictlyInside(relative: string): boolean {
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function foldSegment(segment: string): string {
  return segment.normalize('NFKC').toUpperCase().toLowerCase();
}

function validateSegments(relative: string): string | null {
  const segments = relative.split(path.sep);
  if (segments.length === 0) return 'Target path is empty.';
  for (const segment of segments) {
    const folded = foldSegment(segment);
    if (segment === '' || segment === '.' || segment === '..' || folded === '.' || folded === '..') {
      return 'Target path contains an invalid path segment.';
    }
    if (segment.startsWith('.') || folded.startsWith('.')) {
      return `Writing hidden files or directories ('${segment}') is not allowed for this agent.`;
    }
    if (RESERVED_FILENAMES.has(folded)) {
      return `Writing runtime or instruction file '${segment}' is not allowed for this agent.`;
    }
  }
  if (RESERVED_TOP_LEVEL_DIRS.has(foldSegment(segments[0]))) {
    return `Writing inside reserved directory '${segments[0]}' is not allowed for this agent.`;
  }
  return null;
}

function deny(reason: string): RestrictedWriteDecision {
  return { allowed: false, reason };
}
