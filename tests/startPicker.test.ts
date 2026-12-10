import { afterEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ effortLevels: [] as string[], multipleProfiles: false }));

vi.mock('../src/sessions/modelCatalog.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getEffortLevels: () => env.effortLevels,
}));
vi.mock('../src/profiles.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasMultipleProfiles: () => env.multipleProfiles,
}));

const { buildStartPicker } = await import('../src/interactions/directoryBrowser.js');

const state = {
  cwd: '/repo',
  model: 'opus',
  perm: 'default' as const,
  profile: 'default',
  effort: '' as const,
  display: 'compact' as const,
};

function customIds() {
  return buildStartPicker(state).components.map((row) =>
    row.toJSON().components.map((c) => ('custom_id' in c ? c.custom_id : '')),
  );
}

describe('start picker display mode', () => {
  afterEach(() => {
    env.effortLevels = [];
    env.multipleProfiles = false;
  });

  it('is a select menu when a row is free', () => {
    env.effortLevels = ['low', 'high'];
    const rows = customIds();
    expect(rows).toHaveLength(5);
    expect(rows[3]).toEqual(['a4d:display-mode:select']);
    expect(rows[4]).toEqual(['a4d:model:confirm', 'a4d:model:cancel']);
  });

  it('marks the chosen mode as the default option', () => {
    const menu = buildStartPicker(state).components[2]!.toJSON().components[0] as { options: Array<{ value: string; default?: boolean }> };
    expect(menu.options.find((o) => o.default)?.value).toBe('compact');
  });

  it('falls back to a button when effort and account fill the rows', () => {
    env.effortLevels = ['low', 'high'];
    env.multipleProfiles = true;
    const rows = customIds();
    expect(rows).toHaveLength(5);
    expect(rows.flat()).not.toContain('a4d:display-mode:select');
    expect(rows[4]).toEqual(['a4d:model:confirm', 'a4d:model:cancel', 'a4d:display-mode:cycle']);
  });
});
