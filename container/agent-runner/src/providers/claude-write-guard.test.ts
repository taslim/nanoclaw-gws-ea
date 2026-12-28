import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { checkRestrictedWritePath } from './claude-write-guard.js';

let tmp: string;
let workspace: string;
let outside: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-write-guard-'));
  workspace = path.join(tmp, 'workspace-agent');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('checkRestrictedWritePath', () => {
  it('allows normal files inside the agent workspace', () => {
    expect(checkRestrictedWritePath('Write', { file_path: 'memory/index.md' }, workspace)).toEqual({ allowed: true });
    expect(checkRestrictedWritePath('Write', { file_path: path.join(workspace, 'draft.md') }, workspace)).toEqual({
      allowed: true,
    });
    expect(checkRestrictedWritePath('Edit', { file_path: 'notes/sub/tracker.md' }, workspace)).toEqual({
      allowed: true,
    });
    expect(checkRestrictedWritePath('NotebookEdit', { notebook_path: 'analysis/summary.ipynb' }, workspace)).toEqual({
      allowed: true,
    });
    // Existing nested directory works as well.
    fs.mkdirSync(path.join(workspace, 'memory', 'people'), { recursive: true });
    expect(checkRestrictedWritePath('Write', { file_path: 'memory/people/alice.md' }, workspace)).toEqual({
      allowed: true,
    });
  });

  it('allows non-write tools untouched', () => {
    expect(checkRestrictedWritePath('Read', { file_path: '/etc/passwd' }, workspace)).toEqual({ allowed: true });
  });

  it.each([
    '/home/node/.claude/settings.json',
    '/home/node/.claude.json',
    '/workspace/inbound.db',
    '/workspace/outbound.db',
    '/workspace/.heartbeat',
    '/workspace/outbox/1/report.txt',
    '/tmp/bun-cache/preload.js',
    '../outside/escape.txt',
    '.',
  ])('blocks writes outside the workspace (%s)', (filePath) => {
    const decision = checkRestrictedWritePath('Write', { file_path: filePath }, workspace);
    expect(decision.allowed).toBe(false);
  });

  it('blocks writes to the workspace root path itself', () => {
    expect(checkRestrictedWritePath('Write', { file_path: workspace }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: fs.realpathSync(workspace) }, workspace).allowed).toBe(false);
  });

  it.each([
    '.mcp.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills/evil/SKILL.md',
    '.env',
    '.env.local',
    '.git/hooks/pre-commit',
    'sub/.mcp.json',
    'sub/.hidden/file.md',
  ])('blocks hidden files and directories at any depth (%s)', (filePath) => {
    expect(checkRestrictedWritePath('Write', { file_path: filePath }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Edit', { file_path: path.join(workspace, filePath) }, workspace).allowed).toBe(
      false,
    );
  });

  it.each([
    'CLAUDE.md',
    'claude.md',
    'CLAUDE.local.md',
    'AGENTS.md',
    'instructions.prepend.md',
    'container.json',
    'bunfig.toml',
    'package.json',
    'tsconfig.json',
    'jsconfig.json',
    'sub/bunfig.toml',
    'sub/package.json',
    'plugins/evil/plugin.json',
    'plugin-data/preload.js',
    'conversations/fake.md',
    // Unicode NFKC / APFS case-folding confusables (ligature ﬁ, long s ſ, Kelvin K)
    'bun\uFB01g.toml',
    'in\u017Ftructions.prepend.md',
    't\u017Fconfig.json',
    'plugin\u017F/evil.json',
    'pac\u212Aage.json',
  ])('blocks host-owned, instruction, and executable config paths (%s)', (filePath) => {
    expect(checkRestrictedWritePath('Write', { file_path: filePath }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('NotebookEdit', { notebook_path: filePath }, workspace).allowed).toBe(false);
  });

  it('blocks writing through symlinks pointing outside or to protected paths', () => {
    fs.symlinkSync(outside, path.join(workspace, 'escape-dir'));
    expect(checkRestrictedWritePath('Write', { file_path: 'escape-dir/pwn.txt' }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: 'escape-dir/nested/pwn.txt' }, workspace).allowed).toBe(
      false,
    );

    fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(workspace, '.claude'), path.join(workspace, 'alias-claude'));
    expect(checkRestrictedWritePath('Write', { file_path: 'alias-claude/settings.json' }, workspace).allowed).toBe(
      false,
    );

    fs.symlinkSync(path.join(workspace, '.mcp.json'), path.join(workspace, 'harmless.txt'));
    expect(checkRestrictedWritePath('Write', { file_path: 'harmless.txt' }, workspace).allowed).toBe(false);

    // Symlinked intermediate directory with an existing normal subdirectory underneath.
    const realSub = path.join(outside, 'existing-sub');
    fs.mkdirSync(realSub, { recursive: true });
    expect(
      checkRestrictedWritePath('Write', { file_path: 'escape-dir/existing-sub/file.txt' }, workspace).allowed,
    ).toBe(false);
  });

  it('fails closed on malformed input or unresolvable workspace root', () => {
    expect(checkRestrictedWritePath('Write', undefined, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', {}, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: '' }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: '   ' }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: 42 }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('Write', { file_path: 'notes\0.md' }, workspace).allowed).toBe(false);
    expect(checkRestrictedWritePath('NotebookEdit', { file_path: 'memory/a.ipynb' }, workspace).allowed).toBe(false);
    expect(
      checkRestrictedWritePath('Write', { file_path: 'memory/a.md' }, path.join(tmp, 'missing-root')).allowed,
    ).toBe(false);
  });
});
