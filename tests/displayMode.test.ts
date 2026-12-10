import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GuildConfig } from '../src/guild.js';

// In-memory guild configs instead of ~/.agent4discord/guilds/*.json
const store = new Map<string, GuildConfig>();
vi.mock('../src/guild.js', () => ({
  loadGuildConfig: (id: string) => {
    const c = store.get(id);
    return c ? structuredClone(c) : null;
  },
  saveGuildConfig: (c: GuildConfig) => {
    store.set(c.guildId, structuredClone(c));
  },
}));

const {
  forgetChannelDisplayMode,
  getDisplayMode,
  getDisplayOverride,
  loadDisplayOverrides,
  setChannelDisplayMode,
  setDefaultDisplayMode,
} = await import('../src/sessions/displayMode.js');

function guild(id: string, displayModes?: Record<string, string>): GuildConfig {
  return {
    guildId: id,
    generalCategoryId: '',
    sessionsCategoryId: '',
    archiveCategoryId: '',
    generalChannelId: '',
    sessionChannelId: '',
    initializedAt: '',
    initializedBy: '',
    activeSessions: {},
    ...(displayModes && { displayModes: displayModes as GuildConfig['displayModes'] }),
  };
}

beforeEach(() => {
  store.clear();
  setDefaultDisplayMode('full');
});

describe('display mode', () => {
  it('falls back to the bot-wide default without an override', () => {
    expect(getDisplayMode('c-none')).toBe('full');
    setDefaultDisplayMode('focus');
    expect(getDisplayMode('c-none')).toBe('focus');
    expect(getDisplayOverride('c-none')).toBeUndefined();
  });

  it('sets, persists and clears a channel override', () => {
    store.set('g1', guild('g1'));
    setChannelDisplayMode('g1', 'c1', 'focus');
    expect(getDisplayMode('c1')).toBe('focus');
    expect(store.get('g1')?.displayModes).toEqual({ c1: 'focus' });

    setChannelDisplayMode('g1', 'c1', null);
    expect(getDisplayMode('c1')).toBe('full');
    expect(store.get('g1')?.displayModes).toBeUndefined();
  });

  it('keeps an explicit override when the default changes', () => {
    store.set('g1', guild('g1'));
    setChannelDisplayMode('g1', 'c2', 'full');
    setDefaultDisplayMode('focus');
    expect(getDisplayMode('c2')).toBe('full');
    setChannelDisplayMode('g1', 'c2', null);
  });

  it('loads saved overrides and skips invalid values', () => {
    store.set('g2', guild('g2', { c3: 'focus', c4: 'loud' }));
    loadDisplayOverrides('g2');
    expect(getDisplayMode('c3')).toBe('focus');
    expect(getDisplayOverride('c4')).toBeUndefined();
    forgetChannelDisplayMode('g2', 'c3');
  });

  it('forgets a deleted channel and writes nothing for channels without an override', () => {
    store.set('g3', guild('g3'));
    setChannelDisplayMode('g3', 'c5', 'focus');
    forgetChannelDisplayMode('g3', 'c5');
    expect(getDisplayOverride('c5')).toBeUndefined();
    expect(store.get('g3')?.displayModes).toBeUndefined();

    store.delete('g3');
    expect(() => forgetChannelDisplayMode('g3', 'c-unknown')).not.toThrow();
  });

  it('refuses to save for a guild that is not set up', () => {
    expect(() => setChannelDisplayMode('missing', 'c6', 'focus')).toThrow(/Guild config not found/);
    expect(getDisplayOverride('c6')).toBeUndefined();
  });
});
