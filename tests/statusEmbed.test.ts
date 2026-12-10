import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildStatusEmbed,
  COLORS,
  effortFromEmbed,
  permissionModeFromEmbed,
  profileFromEmbed,
} from '../src/formatters/embedBuilder.js';
import { resolveDisplayMode } from '../src/config.js';

const base = {
  status: 'Session Active',
  color: COLORS.IDLE,
  cwd: '~/repo',
  model: 'opus',
  sessionId: 'abc',
  costUsd: 0,
  startedAt: '2026-12-08T00:00:00.000Z',
};

const fieldsOf = (opts: Parameters<typeof buildStatusEmbed>[0]) =>
  ({ fields: (buildStatusEmbed(opts).toJSON().fields ?? []) as Array<{ name: string; value: string }> });

describe('status embed round trip', () => {
  it('reads back permission mode, effort and profile', () => {
    const embed = fieldsOf({ ...base, permissionMode: 'bypassPermissions', effort: 'high', profile: 'work' });
    expect(permissionModeFromEmbed(embed)).toBe('bypassPermissions');
    expect(effortFromEmbed(embed)).toBe('high');
    expect(profileFromEmbed(embed)).toBe('work');
  });

  it('omits effort and profile when default, and shows Default permissions', () => {
    const embed = fieldsOf(base);
    expect(embed.fields.map((f) => f.name)).not.toContain('Effort');
    expect(effortFromEmbed(embed)).toBeUndefined();
    expect(permissionModeFromEmbed(embed)).toBe('default');
  });

  it('ignores unknown values', () => {
    const embed = { fields: [{ name: 'Permissions', value: 'Whatever' }, { name: 'Effort', value: 'turbo' }] };
    expect(permissionModeFromEmbed(embed)).toBeUndefined();
    expect(effortFromEmbed(embed)).toBeUndefined();
  });
});

describe('resolveDisplayMode', () => {
  afterEach(() => {
    delete process.env['A4D_DISPLAY_MODE'];
  });

  it('defaults to focus and accepts compact and full', () => {
    expect(resolveDisplayMode(undefined)).toBe('focus');
    expect(resolveDisplayMode('loud')).toBe('focus');
    expect(resolveDisplayMode('compact')).toBe('compact');
    expect(resolveDisplayMode('full')).toBe('full');
  });

  it('lets A4D_DISPLAY_MODE win over the config file', () => {
    process.env['A4D_DISPLAY_MODE'] = 'compact';
    expect(resolveDisplayMode('full')).toBe('compact');
  });

  it('ignores an invalid env value instead of overriding a valid file value, case-insensitively', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env['A4D_DISPLAY_MODE'] = 'verbose';
    expect(resolveDisplayMode('full')).toBe('full');
    process.env['A4D_DISPLAY_MODE'] = 'FULL';
    expect(resolveDisplayMode('focus')).toBe('full');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('effort helpers', () => {
  it('recognises levels and labels the default', async () => {
    const { effortLabel, isEffortLevel } = await import('../src/sessions/effort.js');
    expect(isEffortLevel('xhigh')).toBe(true);
    expect(isEffortLevel('turbo')).toBe(false);
    expect(isEffortLevel(undefined)).toBe(false);
    expect(effortLabel('xhigh')).toBe('Extra high');
    expect(effortLabel(undefined)).toBe('Default');
  });
});
