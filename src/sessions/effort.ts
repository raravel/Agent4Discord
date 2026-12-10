// Reasoning effort levels shared by the session picker, `/a4d effort` and the status embed.
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

export type { EffortLevel };

export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** Label for an effort level; undefined (no level set) is the model's default. */
export function effortLabel(level: EffortLevel | undefined | ''): string {
  return level ? EFFORT_LABELS[level] : 'Default';
}
