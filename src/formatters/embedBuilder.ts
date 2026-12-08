import { EmbedBuilder } from 'discord.js';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { isEffortLevel, type EffortLevel } from '../sessions/effort.js';

// Embed color constants
export const COLORS = {
  STREAMING: 0xfee75c,    // Yellow -- active streaming
  THINKING: 0x9b59b6,     // Purple -- thinking in progress
  TOOL_PROGRESS: 0xe67e22, // Orange -- tool executing
  IDLE: 0x57f287,         // Green -- session idle
  RUNNING: 0xfee75c,      // Yellow -- session running
  PERMISSION: 0xe67e22,   // Orange -- awaiting permission
  STOPPED: 0xed4245,      // Red -- session stopped
  ARCHIVED: 0x95a5a6,     // Grey -- session archived
  ERROR: 0xed4245,        // Red -- error
} as const;

const PROFILE_FIELD = 'Profile';
const PERMISSIONS_FIELD = 'Permissions';
const EFFORT_FIELD = 'Effort';

const PERM_LABELS: Record<string, string> = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  bypassPermissions: 'Bypass Permissions',
  plan: 'Plan Mode',
};

type EmbedLike = { fields: Array<{ name: string; value: string }> } | undefined;

/**
 * Read the permission mode back from a status embed (it shows a label such as "Accept Edits").
 * Undefined when the field is missing or unrecognised.
 */
export function permissionModeFromEmbed(embed: EmbedLike): PermissionMode | undefined {
  const value = embed?.fields.find((f) => f.name === PERMISSIONS_FIELD)?.value;
  if (!value) return undefined;
  if (value in PERM_LABELS) return value as PermissionMode;
  const match = Object.entries(PERM_LABELS).find(([, label]) => label === value);
  return match ? (match[0] as PermissionMode) : undefined;
}

/** Read the effort level back from a status embed (undefined = the model's default). */
export function effortFromEmbed(embed: EmbedLike): EffortLevel | undefined {
  const value = embed?.fields.find((f) => f.name === EFFORT_FIELD)?.value;
  return isEffortLevel(value) ? value : undefined;
}

/** Read the profile name back from a status embed (undefined when the embed has none). */
export function profileFromEmbed(embed: EmbedLike): string | undefined {
  return embed?.fields.find((f) => f.name === PROFILE_FIELD)?.value;
}

/**
 * Build a session status embed.
 */
export function buildStatusEmbed(opts: {
  status: string;
  color: number;
  cwd: string;
  model: string;
  sessionId: string;
  costUsd: number;
  startedAt: string;
  permissionMode?: string;
  /** Claude account profile; the field is omitted for the default profile. */
  profile?: string;
  /** Reasoning effort; the field is omitted when the model's default is used. */
  effort?: string;
}): EmbedBuilder {
  const fields = [
    { name: 'Directory', value: opts.cwd, inline: true },
    { name: 'Model', value: opts.model, inline: true },
    { name: PERMISSIONS_FIELD, value: PERM_LABELS[opts.permissionMode ?? 'default'] ?? opts.permissionMode ?? 'Default', inline: true },
    ...(opts.effort ? [{ name: EFFORT_FIELD, value: opts.effort, inline: true }] : []),
    ...(opts.profile && opts.profile !== 'default'
      ? [{ name: PROFILE_FIELD, value: opts.profile, inline: true }]
      : []),
    { name: 'Session ID', value: opts.sessionId || 'pending', inline: false },
    { name: 'Cost', value: `$${opts.costUsd.toFixed(4)}`, inline: true },
    { name: 'Started', value: opts.startedAt, inline: true },
  ];

  return new EmbedBuilder()
    .setTitle(`${opts.status}`)
    .setColor(opts.color)
    .addFields(fields);
}

/**
 * Build an error embed.
 */
export function buildErrorEmbed(message: string): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle('Error')
    .setDescription(message)
    .setColor(COLORS.ERROR);
}
