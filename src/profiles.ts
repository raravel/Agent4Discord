// Claude account profiles: each profile runs the CLI against its own CLAUDE_CONFIG_DIR
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const DEFAULT_PROFILE = 'default';

export interface Profile {
  name: string;
  /** Absolute CLAUDE_CONFIG_DIR; undefined for the default profile (inherits the bot's environment). */
  configDir?: string;
}

/**
 * Entries linked from the default config dir into each profile so every account sees the
 * same session history, settings, memory and skills. Credentials (.claude.json / keychain)
 * are never shared, which is what keeps the accounts separate.
 */
const SHARED_ENTRIES = ['projects', 'settings.json', 'CLAUDE.md', 'skills', 'agents', 'commands', 'plugins'];

let profiles: Profile[] = [{ name: DEFAULT_PROFILE }];

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/** The config dir the default profile uses. */
export function defaultClaudeDir(): string {
  const fromEnv = process.env['CLAUDE_CONFIG_DIR'];
  return fromEnv ? expandHome(fromEnv) : path.join(os.homedir(), '.claude');
}

/** Parse the `profiles` config value: `{ "<name>": "<claude config dir>" }`. Invalid entries are skipped. */
export function parseProfiles(raw: unknown): Profile[] {
  const result: Profile[] = [{ name: DEFAULT_PROFILE }];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return result;

  for (const [name, dir] of Object.entries(raw as Record<string, unknown>)) {
    if (name === DEFAULT_PROFILE || !/^[\w.-]{1,32}$/.test(name)) {
      console.warn(`[profiles] Skipping profile "${name}": names must be 1-32 chars of letters, digits, _ . - and not "default"`);
      continue;
    }
    if (typeof dir !== 'string' || dir.length === 0) {
      console.warn(`[profiles] Skipping profile "${name}": value must be a directory path`);
      continue;
    }
    result.push({ name, configDir: expandHome(dir) });
  }
  return result;
}

export function setProfiles(list: Profile[]): void {
  profiles = list.length > 0 ? list : [{ name: DEFAULT_PROFILE }];
}

export function getProfiles(): Profile[] {
  return profiles;
}

export function hasMultipleProfiles(): boolean {
  return profiles.length > 1;
}

export function isKnownProfile(name: string): boolean {
  return profiles.some((p) => p.name === name);
}

/** Normalize an untrusted profile name (embed field, footer, stored entry) to a known one. */
export function resolveProfileName(name: string | undefined | null): string {
  return name && isKnownProfile(name) ? name : DEFAULT_PROFILE;
}

/**
 * Environment for a session's CLI process. Undefined means "inherit process.env",
 * which is what the default profile wants.
 */
export function profileEnv(name: string | undefined): Record<string, string | undefined> | undefined {
  const profile = profiles.find((p) => p.name === name);
  if (!profile?.configDir) return undefined;
  return { ...process.env, CLAUDE_CONFIG_DIR: profile.configDir };
}

/**
 * Create each profile's config dir and link the shared entries from the default dir.
 * Only fills in missing entries; anything already present in a profile dir is left alone.
 */
export function ensureSharedState(): void {
  const source = defaultClaudeDir();
  for (const profile of profiles) {
    if (!profile.configDir || path.resolve(profile.configDir) === path.resolve(source)) continue;
    try {
      fs.mkdirSync(profile.configDir, { recursive: true });
    } catch (err) {
      console.error(`[profiles] Cannot create ${profile.configDir}:`, err);
      continue;
    }
    for (const entry of SHARED_ENTRIES) {
      const from = path.join(source, entry);
      const to = path.join(profile.configDir, entry);
      if (!fs.existsSync(from)) continue;
      let present = false;
      try {
        fs.lstatSync(to);
        present = true;
      } catch {
        // Missing -- link it below
      }
      if (present) {
        if (entry === 'projects' && !isLinkTo(to, from)) {
          console.warn(
            `[profiles] ${to} is not linked to ${from}; sessions from profile "${profile.name}" ` +
            'will not be visible to other profiles and cannot be switched across accounts.',
          );
        }
        continue;
      }
      try {
        fs.symlinkSync(from, to);
        console.log(`[profiles] Linked ${to} -> ${from}`);
      } catch (err) {
        console.error(`[profiles] Failed to link ${to}:`, err);
      }
    }
  }
}

function isLinkTo(link: string, target: string): boolean {
  try {
    return fs.realpathSync(link) === fs.realpathSync(target);
  } catch {
    return false;
  }
}
