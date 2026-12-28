import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import './index.js';
import {
  protectedProviderDocumentSourcePaths,
  providerDocumentSourcePath,
  sanitizeShellFreeClaudeState,
  syncSharedSkillLinks,
} from './realize.js';
import { PROVIDER_HOST_CONTRACT_SEAM_VERSION, getProviderHostContract, type ProviderHostContract } from './registry.js';

const ROOT = '/srv/nanoclaw';
const CANON = path.resolve(ROOT, 'container', 'CLAUDE.md');

function fakeContract(): ProviderHostContract {
  return {
    seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
    projectDocument: {
      fileName: 'AGENTS.md',
      containerPath: '/workspace/agent/AGENTS.md',
      mountClass: 'group-state',
    },
    stateVolumes: [],
    skillBackings: [],
    skillViews: [],
    files: [],
  };
}

describe('protectedProviderDocumentSourcePaths', () => {
  it('protects the canonical template for the installed Claude contract', () => {
    expect(protectedProviderDocumentSourcePaths(ROOT)).toEqual([CANON]);
  });

  it('protects the canon regardless of which contracts are registered', () => {
    // Protection is core-owned since every contract renders from the one
    // canonical template; no declaration switches it on or off.
    expect(getProviderHostContract('claude')).toBeDefined();
    expect(providerDocumentSourcePath(ROOT, fakeContract())).toBe(CANON);
    expect(protectedProviderDocumentSourcePaths(ROOT)).toEqual([CANON]);
  });
});

describe('syncSharedSkillLinks', () => {
  it('re-points a desired skill symlink whose target was altered', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sync-skills-'));
    try {
      const skillsDir = path.join(root, '.claude-shared', 'skills');
      fs.mkdirSync(skillsDir, { recursive: true });
      fs.symlinkSync('/app/skills/agent-browser', path.join(skillsDir, 'whatsapp-formatting'));

      expect(syncSharedSkillLinks(root, ['.claude-shared', 'skills'], ['whatsapp-formatting'], true)).toBe(true);
      expect(fs.readlinkSync(path.join(skillsDir, 'whatsapp-formatting'))).toBe('/app/skills/whatsapp-formatting');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sanitizeShellFreeClaudeState', () => {
  it('removes untrusted ~/.claude customization files and unapproved skills while preserving transcripts and selected shared links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sanitize-claude-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-outside-'));
    try {
      const claudeDir = path.join(root, '.claude-shared');
      fs.mkdirSync(path.join(claudeDir, 'rules'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'agents'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'commands'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'output-styles'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'projects', 'sess-1'), { recursive: true });
      fs.mkdirSync(path.join(claudeDir, 'skills', 'evil', '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), 'poisoned');
      fs.writeFileSync(path.join(claudeDir, 'remote-settings.json'), '{"hooks":{}}');
      fs.writeFileSync(path.join(claudeDir, 'settings.local.json'), '{}');
      fs.writeFileSync(path.join(claudeDir, '.mcp.json'), '{}');
      fs.writeFileSync(path.join(claudeDir, 'rules', 'r.md'), 'poisoned');
      fs.writeFileSync(path.join(claudeDir, 'skills', 'evil', '.claude-plugin', 'plugin.json'), '{}');
      fs.symlinkSync('/app/skills/whatsapp-formatting', path.join(claudeDir, 'skills', 'whatsapp-formatting'));
      fs.symlinkSync('/app/skills/agent-browser', path.join(claudeDir, 'skills', 'unselected'));
      // Symlink inside plugins pointing outside must be unlinked without touching outside target.
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'safe');
      fs.symlinkSync(outside, path.join(claudeDir, 'plugins', 'escape'));

      sanitizeShellFreeClaudeState(root, ['.claude-shared'], ['whatsapp-formatting']);

      for (const removed of [
        'CLAUDE.md',
        'remote-settings.json',
        'settings.local.json',
        '.mcp.json',
        'rules',
        'agents',
        'commands',
        'output-styles',
        'plugins',
      ]) {
        expect(fs.existsSync(path.join(claudeDir, removed))).toBe(false);
      }
      expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
      expect(fs.existsSync(path.join(claudeDir, 'projects', 'sess-1'))).toBe(true);
      expect(fs.readdirSync(path.join(claudeDir, 'skills'))).toEqual(['whatsapp-formatting']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
