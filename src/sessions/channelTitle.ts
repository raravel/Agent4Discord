// Session channels follow the session's title: the one Claude Code shows in its resume list.
import { getSessionInfo, type SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import type { TextChannel } from 'discord.js';

const MAX_NAME = 100;
/** Names the bot gives a channel before the session has a title (`a4d-<dir>`, `a4d-<dir>-fork`). */
const DEFAULT_PREFIX = 'a4d-';
const FORK_SUFFIX = '-fork';
/** Discord allows 2 renames per channel per 10 minutes; leave room for one made by hand. */
const RENAME_INTERVAL_MS = 5 * 60_000;
/** Claude Code writes the title in the background, sometimes just after the first turn ends. */
const RETRY_MS = 15_000;

/** The title and channel name the bot last applied, per channel. */
const applied = new Map<string, { title: string; name: string }>();
const lastRename = new Map<string, number>();
const retries = new Map<string, ReturnType<typeof setTimeout>>();

/** Custom (`/rename`) or AI-generated title; never the first-prompt fallback of `summary`. */
export function sessionTitle(info: SDKSessionInfo | undefined): string | undefined {
  if (!info) return undefined;
  const title = info.customTitle?.trim() || (info.summary !== info.firstPrompt ? info.summary?.trim() : '');
  return title || undefined;
}

/** "Chế độ focus view" → "chế-độ-focus-view". Empty when the title has no letters or digits. */
export function channelNameFromTitle(title: string, suffix = ''): string {
  const slug = title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return '';
  return slug.slice(0, MAX_NAME - suffix.length).replace(/-+$/, '') + suffix;
}

/**
 * Rename a session channel after its session's title. Only channels that still carry a name the bot
 * gave them are renamed, so a name set by hand in Discord stays. Never throws.
 */
export async function syncChannelName(
  channel: TextChannel,
  sessionId: string | undefined,
  cwd: string,
  retry = true,
): Promise<void> {
  try {
    const current = channel.name;
    if (!sessionId || sessionId === 'pending' || !current) return;
    const last = applied.get(channel.id);
    const isDefault = current.startsWith(DEFAULT_PREFIX);
    if (!isDefault && last && current !== last.name) return; // renamed by hand since the bot named it

    const title = sessionTitle(await getSessionInfo(sessionId, { dir: cwd }).catch(() => undefined));
    if (!title) {
      if (retry && !retries.has(channel.id)) {
        const timer = setTimeout(() => {
          retries.delete(channel.id);
          void syncChannelName(channel, sessionId, cwd, false);
        }, RETRY_MS);
        timer.unref?.();
        retries.set(channel.id, timer);
      }
      return;
    }

    const suffix = current.endsWith(FORK_SUFFIX) ? FORK_SUFFIX : '';
    const name = channelNameFromTitle(title, suffix);
    if (!name) return;
    if (name === current) {
      // Already named after this title, e.g. by this bot before a restart
      applied.set(channel.id, { title, name });
      return;
    }
    if (!isDefault && current !== last?.name) return; // a name set by hand
    if (last?.title === title) return; // Discord stored the name differently; nothing new to apply
    if (Date.now() - (lastRename.get(channel.id) ?? 0) < RENAME_INTERVAL_MS) return; // next turn tries again

    lastRename.set(channel.id, Date.now());
    await channel.setName(name, 'Follow the Claude Code session title');
    // Discord may normalise the name; remember what it actually stored
    applied.set(channel.id, { title, name: channel.name });
  } catch (err) {
    console.error(`[channel-title] Failed to rename channel ${channel.id}:`, err);
  }
}

/** Drop the state of a deleted channel. */
export function forgetChannelName(channelId: string): void {
  applied.delete(channelId);
  lastRename.delete(channelId);
  const timer = retries.get(channelId);
  if (timer) clearTimeout(timer);
  retries.delete(channelId);
}
