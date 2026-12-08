// Per-channel display mode: how much of each turn a session channel shows.
import type { DisplayMode } from '../config.js';
import { loadGuildConfig, saveGuildConfig } from '../guild.js';

export type { DisplayMode };

export const DISPLAY_MODES: readonly DisplayMode[] = ['focus', 'compact', 'full'];

/** Labels and one-line descriptions shared by `/a4d display` and the session start picker. */
export const DISPLAY_MODE_INFO: Record<DisplayMode, { label: string; description: string }> = {
  focus: { label: 'Focus', description: 'Only the final reply of each turn' },
  compact: { label: 'Compact', description: 'Final reply plus one live status line (tools, files)' },
  full: { label: 'Full', description: 'Streaming text, thinking, tool threads and diffs' },
};

let defaultMode: DisplayMode = 'focus';

// In-memory copy of every guild's `displayModes`, so stream events never touch the disk
const overrides = new Map<string, DisplayMode>();

export function isDisplayMode(value: unknown): value is DisplayMode {
  return value === 'focus' || value === 'compact' || value === 'full';
}

/** Set the bot-wide default (from config.json / A4D_DISPLAY_MODE). */
export function setDefaultDisplayMode(mode: DisplayMode): void {
  defaultMode = mode;
}

export function getDefaultDisplayMode(): DisplayMode {
  return defaultMode;
}

/** The channel's own override, if it has one. */
export function getDisplayOverride(channelId: string): DisplayMode | undefined {
  return overrides.get(channelId);
}

/** Effective mode for a channel: its override, else the bot-wide default. */
export function getDisplayMode(channelId: string): DisplayMode {
  return overrides.get(channelId) ?? defaultMode;
}

/** Load a guild's persisted overrides into memory (call once per guild at startup). */
export function loadDisplayOverrides(guildId: string): void {
  const saved = loadGuildConfig(guildId)?.displayModes ?? {};
  for (const [channelId, mode] of Object.entries(saved)) {
    if (isDisplayMode(mode)) overrides.set(channelId, mode);
  }
}

/**
 * Set a channel's override, or remove it with `null` so the channel follows the default again.
 * Persisted in the guild config, keyed by channel, so it survives restarts, resume and profile switches.
 */
export function setChannelDisplayMode(guildId: string, channelId: string, mode: DisplayMode | null): void {
  const config = loadGuildConfig(guildId);
  if (!config) throw new Error(`Guild config not found for guild ${guildId}`);

  const saved = { ...config.displayModes };
  if (mode) saved[channelId] = mode;
  else delete saved[channelId];

  if (Object.keys(saved).length > 0) config.displayModes = saved;
  else delete config.displayModes;
  saveGuildConfig(config);

  if (mode) overrides.set(channelId, mode);
  else overrides.delete(channelId);
}

/** Drop a deleted channel's override. No-op (and no disk write) when it has none. */
export function forgetChannelDisplayMode(guildId: string, channelId: string): void {
  if (!overrides.has(channelId)) return;
  try {
    setChannelDisplayMode(guildId, channelId, null);
  } catch {
    overrides.delete(channelId);
  }
}
