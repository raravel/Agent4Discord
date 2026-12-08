import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextChannel } from 'discord.js';
import {
  CompactProgress,
  formatDuration,
  renderLive,
  renderSummary,
  shortToolName,
  type CompactSnapshot,
} from '../src/sessions/compactProgress.js';

const snap = (over: Partial<CompactSnapshot> = {}): CompactSnapshot => ({
  toolCalls: 0,
  counts: [],
  filesChanged: 0,
  current: '',
  elapsedMs: 0,
  ...over,
});

describe('compact status text', () => {
  it('formats durations', () => {
    expect(formatDuration(4_400)).toBe('4s');
    expect(formatDuration(72_000)).toBe('1m 12s');
    expect(formatDuration(3_780_000)).toBe('1h 3m');
  });

  it('shortens MCP tool names', () => {
    expect(shortToolName('mcp__discord__attach_file')).toBe('discord:attach_file');
    expect(shortToolName('Bash')).toBe('Bash');
  });

  it('renders the live line on one line per item, escaping markdown', () => {
    const text = renderLive(snap({ toolCalls: 1, current: 'Bash: echo *hi*\n  && ls', elapsedMs: 3_000 }));
    expect(text).toBe('-# ⏳ Working · 1 tool call · 3s\n-# Bash: echo \\*hi\\* && ls');
  });

  it('summarises the busiest tools and changed files', () => {
    const text = renderSummary(snap({
      toolCalls: 9,
      counts: [['Read', 1], ['Bash', 3], ['Edit', 2], ['Grep', 1], ['Glob', 2]],
      filesChanged: 1,
      elapsedMs: 72_000,
    }), true);
    expect(text).toBe('-# ✅ 9 tool calls · 1m 12s · Bash ×3, Edit ×2, Glob ×2, Read ×1 +1 more · 1 file changed');
    expect(renderSummary(snap({ toolCalls: 1, counts: [['Bash', 1]] }), false)).toBe('-# ⚠️ 1 tool call · 0s · Bash ×1');
  });
});

describe('CompactProgress', () => {
  let sent: Array<{ content: string; allowedMentions: unknown }>;
  let edits: Array<{ content: string; allowedMentions: unknown }>;
  let channel: TextChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    edits = [];
    channel = {
      send: vi.fn(async (opts) => {
        sent.push(opts);
        return { edit: vi.fn(async (o) => { edits.push(o); }) };
      }),
    } as unknown as TextChannel;
  });

  afterEach(() => vi.useRealTimers());

  it('posts nothing for a turn without tool calls', async () => {
    const progress = new CompactProgress(channel);
    progress.status('💭 Thinking…');
    progress.touch();
    await vi.runAllTimersAsync();
    await progress.finish(true);
    expect(sent).toHaveLength(0);
  });

  it('creates one message on the first tool, throttles edits, and ends with the summary', async () => {
    const progress = new CompactProgress(channel);
    progress.tool('Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('1 tool call');
    expect(sent[0].allowedMentions).toEqual({ parse: [] });

    progress.tool('Bash', { command: 'npm test' });
    progress.tool('Edit', { file_path: '/repo/a.ts', old_string: 'b', new_string: 'c' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(edits).toHaveLength(0); // still inside the throttle window
    await vi.advanceTimersByTimeAsync(2_000);
    expect(edits).toHaveLength(1);
    expect(edits[0].content).toContain('3 tool calls');

    await progress.finish(true);
    expect(sent).toHaveLength(1);
    expect(edits.at(-1)?.content).toMatch(/^-# ✅ 3 tool calls · \d+s · Edit ×2, Bash ×1 · 1 file changed$/);
  });
});
