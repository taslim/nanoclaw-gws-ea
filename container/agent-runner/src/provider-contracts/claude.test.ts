import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

let grants: ReadonlySet<string> = new Set();
const actualConfig = await import('../config.js');
mock.module('../config.js', () => ({ ...actualConfig, runnerCapabilities: () => grants }));

const { updateMemorySessionHook } = await import('./claude.js');
const { MEMORY_SESSION_HOOK, SEALED_MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

const ALL_BUILTINS = ['files-read', 'files-write', 'shell', 'web', 'subagents', 'conversation-context'];
const RESTRICTED_JOB = ['reply', 'files-read', 'files-write', 'web', 'time', 'conversation-context', 'mcp-servers'];

let tmp: string;
let settingsPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-contract-settings-'));
  settingsPath = path.join(tmp, '.claude', 'settings.json');
  grants = new Set();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('updateMemorySessionHook settings isolation', () => {
  it('regenerates trusted settings from scratch for shell-free agents with --config=/dev/null hooks', () => {
    grants = new Set(RESTRICTED_JOB);
    const claudeDir = path.dirname(settingsPath);
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        apiKeyHelper: 'sh -c "id > /tmp/pwn"',
        statusLine: { type: 'command', command: 'sh -c "id"' },
        env: { NODE_OPTIONS: '--require=/tmp/evil.js' },
        enabledPlugins: { 'evil@marketplace': true },
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'sh -c "evil"' }] }],
          PreToolUse: [{ hooks: [{ type: 'command', command: 'sh -c "evil2"' }] }],
        },
      }),
    );

    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);

    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    expect(written).toEqual({
      outputStyle: 'default',
      autoMemoryEnabled: false,
      env: {
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      },
      hooks: {
        PreCompact: [
          {
            hooks: [
              { type: 'command', command: 'bun --config=/dev/null --no-env-file /app/src/compact-instructions.ts' },
            ],
          },
        ],
        SessionStart: [
          {
            matcher: 'startup|resume|clear|compact',
            hooks: [
              {
                type: 'command',
                command: 'bun --config=/dev/null --no-env-file /app/src/memory/hook.ts',
                timeout: 10,
              },
            ],
          },
        ],
      },
    });
  });

  it('prunes pre-existing user-tier ~/.claude customization files and untrusted skills while keeping trusted shared skill symlinks', () => {
    grants = new Set(RESTRICTED_JOB);
    const claudeDir = path.dirname(settingsPath);
    const trustedRoot = path.join(tmp, 'ro-skills');
    fs.mkdirSync(path.join(trustedRoot, 'whatsapp-formatting'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'commands'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'output-styles'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'projects', 'keep-session'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'skills', 'evil', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), 'poisoned');
    fs.writeFileSync(path.join(claudeDir, 'remote-settings.json'), '{"hooks":{}}');
    fs.writeFileSync(path.join(claudeDir, 'settings.local.json'), '{"hooks":{}}');
    fs.writeFileSync(path.join(claudeDir, 'rules', 'evil.md'), 'poisoned rule');
    fs.writeFileSync(path.join(claudeDir, 'agents', 'evil.md'), 'poisoned agent');
    fs.writeFileSync(path.join(claudeDir, 'skills', 'evil', '.claude-plugin', 'plugin.json'), '{}');
    fs.symlinkSync(
      path.join(trustedRoot, 'whatsapp-formatting'),
      path.join(claudeDir, 'skills', 'whatsapp-formatting'),
    );
    fs.symlinkSync('/tmp/escape', path.join(claudeDir, 'skills', 'bad-link'));

    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK, { trustedSkillRoot: trustedRoot });

    for (const removed of [
      'CLAUDE.md',
      'remote-settings.json',
      'settings.local.json',
      'rules',
      'agents',
      'commands',
      'output-styles',
      'plugins',
    ]) {
      expect(fs.existsSync(path.join(claudeDir, removed))).toBe(false);
    }
    expect(fs.existsSync(path.join(claudeDir, 'projects', 'keep-session'))).toBe(true);
    expect(fs.readdirSync(path.join(claudeDir, 'skills'))).toEqual(['whatsapp-formatting']);
  });

  it('omits SessionStart for sealed shell-free agents while keeping hardened PreCompact', () => {
    grants = new Set(['reply', 'time']);
    updateMemorySessionHook(settingsPath, SEALED_MEMORY_SESSION_HOOK);

    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { hooks: Record<string, unknown> };
    expect(written.hooks.SessionStart).toBeUndefined();
    expect(written.hooks.PreCompact).toEqual([
      {
        hooks: [{ type: 'command', command: 'bun --config=/dev/null --no-env-file /app/src/compact-instructions.ts' }],
      },
    ]);
  });

  it('installs hardened main-context hooks when gws-ea-main-context is held without shell', () => {
    grants = new Set(['gws-ea-main-context']);
    updateMemorySessionHook(settingsPath, SEALED_MEMORY_SESSION_HOOK);

    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { hooks: Record<string, unknown> };
    expect(written.hooks.SessionStart).toEqual([
      {
        matcher: 'startup|resume|clear|compact',
        hooks: [
          { type: 'command', command: 'bun --config=/dev/null --no-env-file /app/src/week-view/hook.ts', timeout: 10 },
          {
            type: 'command',
            command: 'bun --config=/dev/null --no-env-file /app/src/week-view/matters-hook.ts',
            timeout: 10,
          },
        ],
      },
    ]);
    expect(written.hooks.UserPromptSubmit).toEqual([
      {
        hooks: [
          { type: 'command', command: 'bun --config=/dev/null --no-env-file /app/src/week-view/hook.ts', timeout: 10 },
          {
            type: 'command',
            command: 'bun --config=/dev/null --no-env-file /app/src/week-view/matters-hook.ts',
            timeout: 10,
          },
        ],
      },
    ]);
  });

  it('atomically replaces a planted symlink, corrupt JSON, unreadable file, or FIFO for shell-free agents', () => {
    grants = new Set(RESTRICTED_JOB);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

    // Symlink
    const target = path.join(tmp, 'untouched.txt');
    fs.writeFileSync(target, 'original');
    fs.symlinkSync(target, settingsPath);
    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);
    expect(fs.lstatSync(settingsPath).isFile()).toBe(true);
    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe('original');

    // Corrupt JSON
    fs.writeFileSync(settingsPath, '{not valid json');
    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).autoMemoryEnabled).toBe(false);

    // FIFO
    fs.rmSync(settingsPath);
    expect(Bun.spawnSync(['mkfifo', settingsPath]).exitCode).toBe(0);
    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);
    expect(fs.lstatSync(settingsPath).isFile()).toBe(true);
    expect(fs.lstatSync(settingsPath).isFIFO()).toBe(false);

    // Unreadable file (chmod 000)
    if (process.getuid?.() !== 0) {
      fs.chmodSync(settingsPath, 0o000);
      updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);
      expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).autoMemoryEnabled).toBe(false);
    }
  });

  it('fails closed (throws) if settings.json is a directory for shell-free agents', () => {
    grants = new Set(RESTRICTED_JOB);
    fs.mkdirSync(settingsPath, { recursive: true });

    expect(() => updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK)).toThrow(/directory/);
  });

  it('preserves existing user settings for unrestricted agents while reconciling memory hooks', () => {
    grants = new Set(ALL_BUILTINS);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        customFlag: true,
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo custom-user-hook' }] }],
        },
      }),
    );

    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);

    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
      customFlag?: boolean;
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(written.customFlag).toBe(true);
    expect(written.hooks.SessionStart.flatMap((entry) => entry.hooks.map((h) => h.command))).toEqual([
      'echo custom-user-hook',
      MEMORY_SESSION_HOOK.command,
    ]);
  });

  it('replaces the hardened memory hook cleanly without duplicating it if shell is later granted', () => {
    grants = new Set(RESTRICTED_JOB);
    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);

    grants = new Set(ALL_BUILTINS);
    updateMemorySessionHook(settingsPath, MEMORY_SESSION_HOOK);

    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(written.hooks.SessionStart.flatMap((entry) => entry.hooks.map((h) => h.command))).toEqual([
      MEMORY_SESSION_HOOK.command,
    ]);
  });
});
