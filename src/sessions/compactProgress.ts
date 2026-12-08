// Compact display mode: one status line per turn instead of tool threads and live streams.
import { escapeMarkdown, type Message, type TextChannel } from 'discord.js';
import { formatThreadName } from '../formatters/toolFormatter.js';

/** Discord allows ~5 edits per 5s per channel; stay well under it. */
const EDIT_INTERVAL_MS = 2500;
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SUMMARY_TOOLS = 4;
// Tool input can contain "@everyone" or user ids; never ping from a status line
const NO_MENTIONS = { parse: [] };

export interface CompactSnapshot {
  toolCalls: number;
  /** [tool name, count], in first-seen order. */
  counts: Array<[string, number]>;
  filesChanged: number;
  current: string;
  elapsedMs: number;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** `mcp__discord__attach_file` → `discord:attach_file`; built-in tools keep their name. */
export function shortToolName(name: string): string {
  return name.startsWith('mcp__') ? name.split('__').slice(1).join(':') : name;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Status line while the turn runs (Discord `-#` subtext, two lines). */
export function renderLive(snap: CompactSnapshot): string {
  const head = `-# ⏳ Working · ${plural(snap.toolCalls, 'tool call')} · ${formatDuration(snap.elapsedMs)}`;
  const current = escapeMarkdown(snap.current.replace(/\s+/g, ' ').trim()).slice(0, 150);
  return current ? `${head}\n-# ${current}` : head;
}

/** One-line summary left in the channel once the turn ends. */
export function renderSummary(snap: CompactSnapshot, ok: boolean): string {
  const sorted = [...snap.counts].sort((a, b) => b[1] - a[1]);
  const tools = sorted.slice(0, SUMMARY_TOOLS).map(([name, n]) => `${escapeMarkdown(name)} ×${n}`).join(', ');
  const more = sorted.length > SUMMARY_TOOLS ? ` +${sorted.length - SUMMARY_TOOLS} more` : '';
  const parts = [
    `${ok ? '✅' : '⚠️'} ${plural(snap.toolCalls, 'tool call')}`,
    formatDuration(snap.elapsedMs),
    tools + more,
    snap.filesChanged > 0 ? `${plural(snap.filesChanged, 'file')} changed` : '',
  ].filter(Boolean);
  return `-# ${parts.join(' · ')}`;
}

/**
 * Tracks one turn in compact mode. The status message is created on the first tool call, so a turn
 * that only talks posts nothing extra; it is edited in place (throttled) and becomes a one-line
 * summary when the turn ends.
 */
export class CompactProgress {
  private readonly startedAt = Date.now();
  private readonly counts = new Map<string, number>();
  private readonly files = new Set<string>();
  private toolCalls = 0;
  private current = '';
  private message: Message | null = null;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastRender = 0;
  private finished = false;

  constructor(private readonly channel: TextChannel) {}

  /** Record a tool call from an assistant `tool_use` block. */
  tool(name: string, input: Record<string, unknown>): void {
    this.toolCalls++;
    const key = shortToolName(name);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    const file = input['file_path'] ?? input['notebook_path'];
    if (FILE_TOOLS.has(name) && typeof file === 'string') this.files.add(file);
    this.current = formatThreadName(name, input);
    this.schedule();
  }

  /** What Claude is doing between tool calls (thinking, writing). Shown once a status message exists. */
  status(text: string): void {
    this.current = text;
    if (this.toolCalls > 0) this.schedule();
  }

  /** Refresh the elapsed time while a long tool runs. */
  touch(): void {
    if (this.toolCalls > 0) this.schedule();
  }

  /** Replace the live status with the summary. Posts nothing if the turn used no tools. */
  async finish(ok: boolean): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.toolCalls === 0) return;
    await this.render(renderSummary(this.snapshot(), ok));
  }

  private snapshot(): CompactSnapshot {
    return {
      toolCalls: this.toolCalls,
      counts: [...this.counts],
      filesChanged: this.files.size,
      current: this.current,
      elapsedMs: Date.now() - this.startedAt,
    };
  }

  private schedule(): void {
    if (this.finished || this.timer) return;
    const wait = Math.max(0, this.lastRender + EDIT_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.finished) void this.render(renderLive(this.snapshot()));
    }, wait);
  }

  /** Send or edit the status message; queued so a send in flight is never overtaken by an edit. */
  private render(content: string): Promise<void> {
    this.lastRender = Date.now();
    this.queue = this.queue.then(async () => {
      try {
        if (this.message) await this.message.edit({ content, allowedMentions: NO_MENTIONS });
        else this.message = await this.channel.send({ content, allowedMentions: NO_MENTIONS });
      } catch (err) {
        console.error('[compact] Failed to update status message:', err);
      }
    });
    return this.queue;
  }
}
