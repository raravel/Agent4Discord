import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextChannel } from 'discord.js';

const info = vi.hoisted(() => ({ current: undefined as Record<string, unknown> | undefined }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ getSessionInfo: vi.fn(async () => info.current) }));

const { channelNameFromTitle, forgetChannelName, sessionTitle, syncChannelName } = await import('../src/sessions/channelTitle.js');

function fakeChannel(name: string) {
  const channel = {
    id: 'c1',
    name,
    setName: vi.fn(async (next: string) => {
      channel.name = next;
      return channel;
    }),
  };
  return channel;
}
const sync = (ch: ReturnType<typeof fakeChannel>) => syncChannelName(ch as unknown as TextChannel, 's1', '/repo', false);
const titled = (title: string) => ({ summary: title, customTitle: title, firstPrompt: 'do the thing' });

describe('channelNameFromTitle', () => {
  it('keeps Vietnamese letters, lowercases and joins words with dashes', () => {
    expect(channelNameFromTitle('Chế độ focus view')).toBe('chế-độ-focus-view');
    expect(channelNameFromTitle('PR #102516: fix / "login"!')).toBe('pr-102516-fix-login');
  });

  it('fits 100 characters including the suffix, and is empty without letters or digits', () => {
    const name = channelNameFromTitle('word '.repeat(40), '-fork');
    expect(name.length).toBeLessThanOrEqual(100);
    expect(name.endsWith('-fork')).toBe(true);
    expect(name).not.toContain('--');
    expect(channelNameFromTitle('🚀 !!')).toBe('');
  });
});

describe('sessionTitle', () => {
  it('ignores the first-prompt fallback', () => {
    expect(sessionTitle({ summary: 'do the thing', firstPrompt: 'do the thing' } as never)).toBeUndefined();
    expect(sessionTitle({ summary: 'Login fix', firstPrompt: 'do the thing' } as never)).toBe('Login fix');
    expect(sessionTitle({ summary: 'x', customTitle: 'Renamed', firstPrompt: 'x' } as never)).toBe('Renamed');
    expect(sessionTitle(undefined)).toBeUndefined();
  });
});

describe('syncChannelName', () => {
  beforeEach(() => {
    forgetChannelName('c1');
    info.current = undefined;
  });

  it('renames a channel that still has its default name', async () => {
    const ch = fakeChannel('a4d-repo');
    info.current = titled('Chế độ focus view');
    await sync(ch);
    expect(ch.setName).toHaveBeenCalledWith('chế-độ-focus-view', expect.any(String));
    await sync(ch);
    expect(ch.setName).toHaveBeenCalledTimes(1);
  });

  it('keeps the -fork suffix of a fork channel', async () => {
    const ch = fakeChannel('a4d-repo-fork');
    info.current = titled('Login fix');
    await sync(ch);
    expect(ch.name).toBe('login-fix-fork');
  });

  it('leaves a channel renamed by hand alone', async () => {
    const ch = fakeChannel('my-own-name');
    info.current = titled('Login fix');
    await sync(ch);
    expect(ch.setName).not.toHaveBeenCalled();
  });

  it('waits for a title, and stays under Discord\'s rename limit when it changes', async () => {
    const ch = fakeChannel('a4d-repo');
    await sync(ch);
    expect(ch.setName).not.toHaveBeenCalled();

    info.current = titled('Login fix');
    await sync(ch);
    info.current = titled('Login and signup fix');
    await sync(ch);
    expect(ch.name).toBe('login-fix');

    vi.useFakeTimers({ now: Date.now() + 6 * 60_000 });
    await sync(ch);
    vi.useRealTimers();
    expect(ch.name).toBe('login-and-signup-fix');
  });

  it('does not count its own name as a manual rename after a restart', async () => {
    const ch = fakeChannel('login-fix');
    info.current = titled('Login fix');
    await sync(ch);
    expect(ch.setName).not.toHaveBeenCalled();

    info.current = titled('Signup fix');
    await sync(ch);
    expect(ch.name).toBe('signup-fix');
  });
});
