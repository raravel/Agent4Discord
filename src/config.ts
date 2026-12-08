import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * How much of a turn is posted to Discord: 'focus' only the final reply, 'compact' the final reply
 * plus one live status line, 'full' everything (streaming, thinking, tool threads).
 */
export type DisplayMode = 'focus' | 'compact' | 'full';

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  claudeModel: string;
  permissionMode: string;
  logLevel: string;
  /** Bot-wide default; a channel can override it with `/a4d display`. */
  displayMode?: DisplayMode;
  /** Extra Claude accounts: `{ "<name>": "<CLAUDE_CONFIG_DIR>" }`. "default" always uses ~/.claude. */
  profiles?: Record<string, string>;
}

export const CONFIG_DIR: string = path.join(os.homedir(), '.agent4discord');
export const CONFIG_PATH: string = path.join(CONFIG_DIR, 'config.json');

const DEFAULTS: Partial<AppConfig> = {
  claudeModel: 'opus',
  permissionMode: 'default',
  logLevel: 'info',
};

export function loadConfig(): AppConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `Config file not found at ${CONFIG_PATH}. Run "agent4discord --setup" first.`
    );
  }

  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  const parsed: unknown = JSON.parse(raw);

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid config file: expected a JSON object.');
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj['discordToken'] !== 'string' || obj['discordToken'].length === 0) {
    throw new Error('Config missing required field: discordToken');
  }

  if (typeof obj['discordClientId'] !== 'string' || obj['discordClientId'].length === 0) {
    throw new Error('Config missing required field: discordClientId');
  }

  return {
    discordToken: obj['discordToken'] as string,
    discordClientId: obj['discordClientId'] as string,
    claudeModel: (typeof obj['claudeModel'] === 'string' ? obj['claudeModel'] : DEFAULTS.claudeModel) as string,
    permissionMode: (typeof obj['permissionMode'] === 'string' ? obj['permissionMode'] : DEFAULTS.permissionMode) as string,
    logLevel: (typeof obj['logLevel'] === 'string' ? obj['logLevel'] : DEFAULTS.logLevel) as string,
    displayMode: resolveDisplayMode(obj['displayMode']),
    ...(typeof obj['profiles'] === 'object' && obj['profiles'] !== null && {
      profiles: obj['profiles'] as Record<string, string>,
    }),
  };
}

function parseDisplayMode(value: unknown): DisplayMode | undefined {
  if (typeof value !== 'string') return undefined;
  const mode = value.trim().toLowerCase();
  return mode === 'focus' || mode === 'compact' || mode === 'full' ? mode : undefined;
}

/**
 * A valid A4D_DISPLAY_MODE env var wins over the config file. Invalid values are ignored with a
 * warning (so a typo never overrides a valid file setting); with nothing valid, 'focus'.
 */
export function resolveDisplayMode(fromFile: unknown): DisplayMode {
  const fromEnv = process.env['A4D_DISPLAY_MODE'];
  const envMode = parseDisplayMode(fromEnv);
  if (envMode) return envMode;
  if (fromEnv) console.warn(`[config] Ignoring A4D_DISPLAY_MODE="${fromEnv}": expected focus, compact or full`);

  const fileMode = parseDisplayMode(fromFile);
  if (fileMode) return fileMode;
  if (fromFile !== undefined) console.warn(`[config] Ignoring displayMode ${JSON.stringify(fromFile)}: expected focus, compact or full`);
  return 'focus';
}

/** The config file as written, keys untouched; null when missing or not a JSON object. */
export function readRawConfig(): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function saveConfig(config: AppConfig): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }

  const data = JSON.stringify(config, null, 2) + '\n';
  fs.writeFileSync(CONFIG_PATH, data, { encoding: 'utf-8' });

  // Set restrictive permissions on non-Windows platforms
  if (process.platform !== 'win32') {
    fs.chmodSync(CONFIG_PATH, 0o600);
  }
}

export function configExists(): boolean {
  return fs.existsSync(CONFIG_PATH);
}
