import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE,
  ensureSharedState,
  expandHome,
  isLoggedIn,
  parseProfiles,
  profileEnv,
  resolveProfileName,
  setProfiles,
} from '../src/profiles.js';

afterEach(() => {
  setProfiles([{ name: DEFAULT_PROFILE }]);
  delete process.env['CLAUDE_CONFIG_DIR'];
});

describe('parseProfiles', () => {
  it('always includes default and expands ~', () => {
    const list = parseProfiles({ work: '~/.claude-work' });
    expect(list.map((p) => p.name)).toEqual(['default', 'work']);
    expect(list[0].configDir).toBeUndefined();
    expect(list[1].configDir).toBe(path.join(os.homedir(), '.claude-work'));
  });

  it('skips invalid names, a redefined default, and non-string dirs', () => {
    const list = parseProfiles({ default: '/x', 'bad name': '/y', ok: 42, good: '/z' });
    expect(list.map((p) => p.name)).toEqual(['default', 'good']);
  });

  it('tolerates missing or malformed config', () => {
    expect(parseProfiles(undefined)).toEqual([{ name: 'default' }]);
    expect(parseProfiles(['a'])).toEqual([{ name: 'default' }]);
  });
});

describe('profileEnv / resolveProfileName', () => {
  it('inherits env for default and sets CLAUDE_CONFIG_DIR for others', () => {
    setProfiles(parseProfiles({ work: '/tmp/claude-work' }));
    expect(profileEnv('default')).toBeUndefined();
    const env = profileEnv('work');
    expect(env?.['CLAUDE_CONFIG_DIR']).toBe('/tmp/claude-work');
    expect(env?.['PATH']).toBe(process.env['PATH']);
  });

  it('falls back to default for unknown names', () => {
    setProfiles(parseProfiles({ work: '/tmp/claude-work' }));
    expect(resolveProfileName('work')).toBe('work');
    expect(resolveProfileName('gone')).toBe('default');
    expect(resolveProfileName(undefined)).toBe('default');
  });
});

describe('ensureSharedState', () => {
  it('links shared entries into missing slots and leaves existing ones alone', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a4d-prof-'));
    const base = path.join(root, 'base');
    const work = path.join(root, 'work');
    fs.mkdirSync(path.join(base, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(base, 'settings.json'), '{}');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'settings.json'), '{"own":true}');
    process.env['CLAUDE_CONFIG_DIR'] = base;
    setProfiles(parseProfiles({ work }));

    ensureSharedState();

    expect(fs.realpathSync(path.join(work, 'projects'))).toBe(fs.realpathSync(path.join(base, 'projects')));
    expect(fs.readFileSync(path.join(work, 'settings.json'), 'utf-8')).toBe('{"own":true}');
    expect(fs.existsSync(path.join(work, '.claude.json'))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('ensureSharedState on a fresh install', () => {
  it('creates projects in the default dir so it is linked before the profile first runs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a4d-prof-'));
    const base = path.join(root, 'base');
    const work = path.join(root, 'work');
    fs.mkdirSync(base);
    process.env['CLAUDE_CONFIG_DIR'] = base;
    setProfiles(parseProfiles({ work }));

    ensureSharedState();

    expect(fs.existsSync(path.join(base, 'projects'))).toBe(true);
    expect(fs.realpathSync(path.join(work, 'projects'))).toBe(fs.realpathSync(path.join(base, 'projects')));
    expect(fs.existsSync(path.join(work, 'skills'))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('expandHome', () => {
  it('accepts ~/ and ~\\ prefixes', () => {
    expect(expandHome('~/.claude-work')).toBe(path.join(os.homedir(), '.claude-work'));
    expect(expandHome('~\\.claude-work')).toBe(path.join(os.homedir(), '.claude-work'));
    expect(expandHome('~')).toBe(os.homedir());
  });
});

describe('isLoggedIn', () => {
  it('accepts OAuth, API keys and third-party providers, and rejects an empty account', () => {
    expect(isLoggedIn({ email: 'a@b.c', tokenSource: 'claude.ai' })).toBe(true);
    expect(isLoggedIn({ apiKeySource: 'ANTHROPIC_API_KEY' })).toBe(true);
    expect(isLoggedIn({ apiProvider: 'bedrock' })).toBe(true);
    expect(isLoggedIn({})).toBe(false);
    expect(isLoggedIn({ tokenSource: 'none', apiKeySource: 'none', apiProvider: 'firstParty' })).toBe(false);
  });
});
