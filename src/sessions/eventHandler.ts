import { ChannelType, ThreadAutoArchiveDuration } from 'discord.js';
import type { Client, TextChannel, ThreadChannel } from 'discord.js';
import type { SDKAssistantMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { sessionManager } from './sessionManager.js';
import { chunkMessage, NO_MENTIONS } from '../formatters/chunker.js';
import { buildStatusEmbed, COLORS } from '../formatters/embedBuilder.js';
import { StreamHandler } from './streamHandler.js';
import { ToolProgressHandler } from './toolProgress.js';
import { formatThreadName, formatToolInput, formatToolResult, sendToThread } from '../formatters/toolFormatter.js';
import { trackChange, consumeChanges, storeDiffs } from './changeTracker.js';
import { buildDiffMessage } from '../interactions/diffViewer.js';
import { getDisplayMode } from './displayMode.js';
import { CompactProgress } from './compactProgress.js';
import { syncChannelName } from './channelTitle.js';

// Track typing indicator intervals per channel
const typingIntervals = new Map<string, ReturnType<typeof setInterval>>();

export function startTyping(channel: TextChannel): void {
  const id = channel.id;
  if (typingIntervals.has(id)) return;
  channel.sendTyping().catch(() => {});
  const interval = setInterval(() => {
    channel.sendTyping().catch(() => {});
  }, 9000);
  typingIntervals.set(id, interval);
}

export function stopTyping(channelId: string): void {
  const interval = typingIntervals.get(channelId);
  if (interval) {
    clearInterval(interval);
    typingIntervals.delete(channelId);
  }
}

// Track active stream handlers per channel (keyed by "channelId:text" or "channelId:thinking")
const activeStreams = new Map<string, StreamHandler>();

// Track active tool progress handlers per channel
const activeToolProgress = new Map<string, ToolProgressHandler>();

// Channels where StreamHandler.finalize() just sent the final text,
// so the 'assistant' handler should skip re-sending it.
const recentlyFinalized = new Set<string>();

// Track tool-call threads per channel for the current turn
const turnThreads = new Map<string, string[]>();

// Map tool_use_id → { thread, toolName } so we can send results back
const toolUseThreads = new Map<string, { thread: ThreadChannel; toolName: string }>();

// Pending tool results that arrived before their thread was created (async race)
interface PendingResult { block: any; resolve: () => void }
const pendingResults = new Map<string, PendingResult[]>();

// tool_use ids whose thread is being created; results for them are queued, whatever the display mode
const threadsInFlight = new Set<string>();

/** Register a thread and flush any pending results that were waiting for it. */
async function registerToolThread(
  toolUseId: string,
  thread: ThreadChannel,
  toolName: string,
): Promise<void> {
  toolUseThreads.set(toolUseId, { thread, toolName });

  const pending = pendingResults.get(toolUseId);
  if (pending) {
    pendingResults.delete(toolUseId);
    for (const p of pending) {
      await sendToolResult(toolUseId, p.block);
      p.resolve();
    }
  }
}

/** Send a tool result block to its matching thread. */
async function sendToolResult(toolUseId: string, block: any): Promise<void> {
  const entry = toolUseThreads.get(toolUseId);
  if (!entry) return;

  const { thread, toolName } = entry;

  let resultText = '';
  if (typeof block.content === 'string') {
    resultText = block.content;
  } else if (Array.isArray(block.content)) {
    resultText = block.content
      .filter((b: any) => b.type === 'text' && b.text)
      .map((b: any) => b.text)
      .join('\n');
  }

  if (!resultText) return;

  const prefix = block.is_error ? '**Error:**\n' : '**Result:**\n';
  const formatted = prefix + formatToolResult(toolName, resultText);

  let attachName: string | undefined;
  if (toolName === 'Bash') {
    attachName = 'output.txt';
  } else if (toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep') {
    attachName = 'result.txt';
  } else if (toolName === 'Agent') {
    attachName = 'agent-output.txt';
  }

  await sendToThread(thread, formatted, attachName);
  toolUseThreads.delete(toolUseId);
}

function trackThread(channelId: string, threadId: string): void {
  const threads = turnThreads.get(channelId) || [];
  threads.push(threadId);
  turnThreads.set(channelId, threads);
}

export function getAndClearTurnThreads(channelId: string): string[] {
  const threads = turnThreads.get(channelId) || [];
  turnThreads.delete(channelId);
  return threads;
}

/**
 * Finalize and clean up all active stream handlers for a given channel.
 */
async function finalizeStreamsForChannel(channelId: string): Promise<boolean> {
  // Collect and remove from map FIRST to prevent re-entrant double-finalize
  const toFinalize: { key: string; handler: StreamHandler }[] = [];
  for (const [key, handler] of activeStreams) {
    if (key.startsWith(channelId + ':')) {
      toFinalize.push({ key, handler });
    }
  }
  for (const { key } of toFinalize) {
    activeStreams.delete(key);
  }

  let hadTextStream = false;
  for (const { key, handler } of toFinalize) {
    if (key.endsWith(':text')) hadTextStream = true;
    await handler.finalize();
  }

  if (hadTextStream) {
    recentlyFinalized.add(channelId);
    setTimeout(() => recentlyFinalized.delete(channelId), 5000);
  }
  return hadTextStream;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return `${count}`;
}

// Compact-mode status line per channel for the current turn
const compactTurns = new Map<string, CompactProgress>();

// Final-reply bookkeeping, so a display mode switch mid-turn neither drops nor repeats the reply:
// the API message currently streaming, the last one whose text was streamed live, and whether
// the latest assistant message with text was shown (streamed or posted) by the time it arrived
const streamingMessage = new Map<string, string>();
const streamedTextMessage = new Map<string, string>();
const finalTextShown = new Map<string, boolean>();

function clearTurnText(channelId: string): void {
  streamingMessage.delete(channelId);
  streamedTextMessage.delete(channelId);
  finalTextShown.delete(channelId);
}

function compactFor(channelId: string, channel: TextChannel): CompactProgress {
  let progress = compactTurns.get(channelId);
  if (!progress) {
    progress = new CompactProgress(channel);
    compactTurns.set(channelId, progress);
  }
  return progress;
}

async function finishCompact(channelId: string, ok: boolean): Promise<void> {
  const progress = compactTurns.get(channelId);
  if (!progress) return;
  compactTurns.delete(channelId);
  await progress.finish(ok);
}

/** Remember Edit/Write calls so the diff thread can show them after the turn. */
function trackFileChange(channelId: string, toolName: string | undefined, input: Record<string, any> | undefined): void {
  if (toolName === 'Edit' && input?.file_path && input.old_string !== undefined) {
    trackChange(channelId, {
      type: 'edit',
      filePath: input.file_path,
      oldString: String(input.old_string),
      newString: String(input.new_string ?? ''),
    });
  } else if (toolName === 'Write' && input?.file_path && input.content !== undefined) {
    trackChange(channelId, {
      type: 'write',
      filePath: input.file_path,
      content: String(input.content),
    });
  }
}

let handlersRegistered = false;

/*
 * Display modes (per channel, see displayMode.ts):
 *   full    — live-streamed text and thinking, a thread per tool call, tool progress, diff thread.
 *   compact — one status line per turn (compactProgress.ts), the final reply, and the diff thread.
 *   focus   — only the final reply.
 * The mode is read on every event, so a switch mid-turn takes effect at once: nothing new opens,
 * and whatever was already open finishes normally.
 */

export function setupEventHandlers(client: Client): void {
  if (handlersRegistered) return;
  handlersRegistered = true;
  // --- Stream events (text / thinking deltas) ---
  sessionManager.on('stream_event', async (channelId: string, msg: any) => {
    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const textChannel = channel as TextChannel;

    // msg may wrap the event in different shapes depending on SDK version
    const event = msg.event || msg;

    if (event.type === 'message_start' && typeof event.message?.id === 'string') {
      streamingMessage.set(channelId, event.message.id);
    }

    if (event.type === 'content_block_start') {
      const blockType = event.content_block?.type;
      const mode = getDisplayMode(channelId);
      if (mode !== 'full') {
        const progress = mode === 'compact' ? compactTurns.get(channelId) : undefined;
        if (blockType === 'thinking') progress?.status('💭 Thinking…');
        else if (blockType === 'text') progress?.status('✍️ Writing…');
        return;
      }
      if (blockType === 'text' || blockType === 'thinking') {
        const handler = new StreamHandler(textChannel, blockType);
        activeStreams.set(`${channelId}:${blockType}`, handler);
        const messageId = streamingMessage.get(channelId);
        if (blockType === 'text' && messageId) streamedTextMessage.set(channelId, messageId);
      }
    }

    if (event.type === 'content_block_delta') {
      if (event.delta?.type === 'text_delta') {
        const handler = activeStreams.get(`${channelId}:text`);
        handler?.push(event.delta.text);
      }
      if (event.delta?.type === 'thinking_delta') {
        const handler = activeStreams.get(`${channelId}:thinking`);
        handler?.push(event.delta.thinking);
      }
    }

    if (event.type === 'content_block_stop') {
      // Finalize all handlers for this channel whose block just stopped
      await finalizeStreamsForChannel(channelId);
    }
  });

  // --- Tool progress events ---
  sessionManager.on('tool_progress', async (channelId: string, msg: any) => {
    const mode = getDisplayMode(channelId);
    if (mode !== 'full' && !activeToolProgress.has(channelId)) {
      if (mode === 'compact') compactTurns.get(channelId)?.touch();
      return;
    }
    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const textChannel = channel as TextChannel;

    const toolName: string = msg.tool_name || msg.name || 'tool';

    if (!activeToolProgress.has(channelId)) {
      const handler = new ToolProgressHandler(textChannel, toolName);
      activeToolProgress.set(channelId, handler);
    }
    activeToolProgress.get(channelId)!.update();
  });

  // --- Assistant messages ---
  sessionManager.on('assistant', async (channelId: string, msg: SDKAssistantMessage) => {
    const mode = getDisplayMode(channelId);

    // Was this message's text shown? In full mode yes (streamed, or posted by the fallback below);
    // otherwise only if it streamed live before a switch away from full
    const blocks = (msg.message?.content ?? []) as Array<{ type: string; text?: string }>;
    if (blocks.some((b) => b.type === 'text' && b.text)) {
      const messageId = msg.message?.id;
      const streamed = messageId !== undefined && streamedTextMessage.get(channelId) === messageId;
      finalTextShown.set(channelId, mode === 'full' || streamed);
    }

    if (mode === 'focus') return;
    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const textChannel = channel as TextChannel;

    // Compact: count tool calls on the status line and keep file changes for the diff thread
    if (mode === 'compact') {
      for (const block of (msg.message?.content ?? []) as Array<{ type: string; name?: string; input?: any }>) {
        if (block.type !== 'tool_use') continue;
        trackFileChange(channelId, block.name, block.input);
        compactFor(channelId, textChannel).tool(block.name || 'unknown', block.input || {});
      }
      return;
    }

    if (msg.message?.content) {
      const contentBlocks = msg.message.content as Array<{
        type: string;
        text?: string;
        name?: string;
        input?: Record<string, any>;
        [key: string]: any;
      }>;

      // Claim the tool_use ids before the first await, so a result that arrives while a thread
      // is still being created gets queued even if the display mode changes meanwhile
      const toolUseBlocks = contentBlocks.filter((b) => b.type === 'tool_use');
      const toolUseIds: string[] = toolUseBlocks
        .map((b) => b.id || (b as any).tool_use_id)
        .filter((id): id is string => typeof id === 'string');
      for (const id of toolUseIds) threadsInFlight.add(id);

      try {
        // Text blocks are handled by StreamHandler via stream_event.
        // Only send text here as a fallback if NO stream handler was active.
        const hadStream = recentlyFinalized.has(channelId) ||
          activeStreams.has(`${channelId}:text`);

        if (!hadStream) {
          for (const block of contentBlocks) {
            if (block.type === 'text' && block.text) {
              const chunks = chunkMessage(block.text);
              for (const chunk of chunks) {
                await textChannel.send({ content: chunk, allowedMentions: NO_MENTIONS });
              }
            }
          }
        }

        // Handle tool_use blocks -- create threads for each
        if (toolUseBlocks.length > 0) {
          if (toolUseBlocks.length > 1) {
            await textChannel.send(
              `\uD83D\uDD27 Executing ${toolUseBlocks.length} tool calls...`,
            );
          }

          for (const block of toolUseBlocks) {
            // Track Edit/Write for diff viewer
            trackFileChange(channelId, block.name, block.input);

            const threadName = formatThreadName(block.name || 'unknown', block.input || {});
            const thread = await textChannel.threads.create({
              name: threadName,
              autoArchiveDuration: 60,
              reason: `A4D tool call: ${block.name || 'unknown'}`,
            });

            const toolName = block.name || 'unknown';
            const inputText = formatToolInput(toolName, block.input || {});

            // Determine a good filename for attachment if content is long
            let attachName: string | undefined;
            if (toolName === 'Write' || toolName === 'Edit') {
              const filePath = (block.input as Record<string, any>)?.file_path || '';
              const basename = filePath.split(/[/\\]/).pop() || 'content.txt';
              attachName = basename;
            } else if (toolName === 'Bash') {
              attachName = 'command-output.txt';
            }

            await sendToThread(thread, inputText, attachName);

            // Track tool_use_id → thread and flush any pending results
            const toolUseId = block.id || (block as any).tool_use_id;
            if (toolUseId) {
              await registerToolThread(toolUseId, thread, toolName);
              threadsInFlight.delete(toolUseId);
            }

            trackThread(channelId, thread.id);
          }
        }
      } finally {
        // A thread that failed to be created will never take its queued results
        for (const id of toolUseIds) {
          if (threadsInFlight.delete(id)) pendingResults.delete(id);
        }
      }
    }
  });

  // --- User messages (tool results) ---
  sessionManager.on('user', async (_channelId: string, msg: SDKUserMessage) => {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      if ((block as any).type !== 'tool_result') continue;

      const toolUseId = (block as any).tool_use_id;
      if (!toolUseId) continue;

      if (toolUseThreads.has(toolUseId)) {
        // Thread already exists — send immediately (even after a switch away from full, so the thread is completed)
        await sendToolResult(toolUseId, block);
      } else if (threadsInFlight.has(toolUseId)) {
        // Thread still being created (async race) — queue for later
        const pending = pendingResults.get(toolUseId) || [];
        pending.push({ block, resolve: () => {} });
        pendingResults.set(toolUseId, pending);
      }
    }
  });

  // --- Local command output (slash command results) ---
  sessionManager.on('local_command_output', async (channelId: string, content: string) => {
    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const textChannel = channel as TextChannel;

    if (content.length <= 2000) {
      await textChannel.send(content);
    } else {
      const { AttachmentBuilder } = await import('discord.js');
      const preview = content.slice(0, 1500) + `\n\n*... truncated (${content.length.toLocaleString()} chars — full output attached)*`;
      const attachment = new AttachmentBuilder(Buffer.from(content, 'utf-8'), { name: 'command-output.txt' });
      await textChannel.send({ content: preview, files: [attachment] });
    }
  });

  // --- Result events ---
  sessionManager.on('result', async (channelId: string, msg: SDKResultMessage) => {
    stopTyping(channelId);
    // Read (and reset) the final-reply state before any early return below
    const shown = finalTextShown.get(channelId);
    clearTurnText(channelId);
    // Compact: turn the status line into its summary first, so it sits above the final reply
    await finishCompact(channelId, msg.subtype === 'success');

    // Clean up any lingering stream handlers
    await finalizeStreamsForChannel(channelId);

    // Clean up any lingering tool progress handlers
    const toolHandler = activeToolProgress.get(channelId);
    if (toolHandler) {
      await toolHandler.finalize();
      activeToolProgress.delete(channelId);
    }

    // Remove hourglass, add checkmark on the last user message
    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;

    const session = sessionManager.getSession(channelId);
    if (!session) return;

    const textChannel = channel as TextChannel;

    // Claude Code titles the session during its first turn; name the channel after it (in the background)
    void syncChannelName(textChannel, session.sessionId, session.cwd);

    // Update the pinned status embed with new cost and extract model name
    let modelName = 'opus';
    try {
      const pinned = await textChannel.messages.fetchPins();
      const statusMsg = pinned.items.find(
        (p) => p.message.author.id === client.user?.id && p.message.embeds.length > 0,
      )?.message;
      if (statusMsg) {
        const embed = statusMsg.embeds[0];
        modelName = embed?.fields.find((f) => f.name === 'Model')?.value ?? 'opus';
        const updatedEmbed = buildStatusEmbed({
          status: 'Session Active',
          color: COLORS.IDLE,
          cwd: embed?.fields.find((f) => f.name === 'Directory')?.value ?? session.cwd,
          model: modelName,
          sessionId: session.sessionId || 'pending',
          costUsd: session.totalCostUsd,
          startedAt: session.createdAt,
          permissionMode: session.permissionMode,
          profile: session.profile,
          effort: session.effort,
        });
        await statusMsg.edit({ embeds: [updatedEmbed] });
      }
    } catch {
      // Status embed update is best-effort
    }

    // Find the most recent user message to update reactions
    try {
      const messages = await textChannel.messages.fetch({ limit: 20 });
      const userMsg = messages.find(
        (m) => !m.author.bot && m.reactions.cache.has('\u23f3'),
      );
      if (userMsg) {
        await userMsg.reactions.cache.get('\u23f3')?.users.remove(client.user!.id).catch(() => {});
        await userMsg.react('\u2705').catch(() => {});
      }
    } catch {
      // Reaction cleanup is best-effort
    }

    // Post the final reply (the SDK's result text) unless it was already shown live. Decided from
    // what happened to the last assistant message, not the current mode, so a switch between that
    // message and this result neither drops nor repeats it.
    const mode = getDisplayMode(channelId);
    const postReply = shown === undefined ? mode !== 'full' : !shown;
    if (msg.subtype === 'success') {
      const resultText = (msg as any).result;
      const finalText: string = typeof resultText === 'string' ? resultText.trim() : '';
      if (postReply && finalText) {
        for (const chunk of chunkMessage(finalText)) {
          await textChannel.send({ content: chunk, allowedMentions: NO_MENTIONS }).catch(() => {});
        }
      }
    } else if (mode !== 'full') {
      await textChannel.send(`Turn ended without a reply (${msg.subtype}).`).catch(() => {});
    }

    // Mention user with statusline info
    if (session.userId) {
      const resultAny = msg as any;
      const durationMs: number = resultAny.duration_ms ?? 0;
      const costUsd: number = resultAny.total_cost_usd ?? session.totalCostUsd;

      // Cumulative usage (for token counts display)
      const usage = resultAny.usage ?? {};
      const inputTokens: number = usage.input_tokens ?? usage.inputTokens ?? 0;
      const outputTokens: number = usage.output_tokens ?? usage.outputTokens ?? 0;
      const cacheRead: number = usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? 0;

      // Real-time context window usage via SDK (same as Claude Code CLI)
      let contextPct: string | null = null;
      try {
        const ctx = await session.query.getContextUsage();
        if (ctx.percentage > 0) {
          contextPct = `ctx ${ctx.percentage.toFixed(1)}%`;
        }
      } catch { /* best-effort */ }

      const durationStr = durationMs >= 60_000
        ? `${(durationMs / 60_000).toFixed(1)}m`
        : `${(durationMs / 1000).toFixed(1)}s`;

      const parts = [
        modelName,
        `${formatTokens(inputTokens)}↓ ${formatTokens(outputTokens)}↑`,
        cacheRead > 0 ? `${formatTokens(cacheRead)} cache` : null,
        contextPct,
        `$${costUsd.toFixed(4)}`,
        durationStr,
      ].filter(Boolean);

      const statusLine = parts.join(' · ');
      await textChannel.send(`<@${session.userId}> Done. │ ${statusLine}`).catch(() => {});
    }

    // Auto-create diff thread if there were file changes (always consume, so they don't leak into the next turn)
    const diffs = consumeChanges(channelId);
    if (diffs.length > 0 && mode !== 'focus') {
      try {
        const totalChanges = diffs.reduce((sum, d) => sum + d.changes.length, 0);
        const threadName =
          diffs.length === 1
            ? `\uD83D\uDCCA ${diffs[0].filePath.split(/[/\\]/).pop()}`
            : `\uD83D\uDCCA Changes (${diffs.length} files)`;

        const diffThread = await textChannel.threads.create({
          name: threadName.slice(0, 100),
          autoArchiveDuration: ThreadAutoArchiveDuration.OneHour,
          type: ChannelType.PublicThread,
          reason: `A4D diff viewer — ${totalChanges} change(s)`,
        });

        storeDiffs(diffThread.id, diffs);
        const diffMsg = buildDiffMessage(diffs, 0, 0);
        await diffThread.send(diffMsg);
      } catch (err) {
        console.error('[diff] Failed to create diff thread:', err);
      }
    }
  });

  // A turn cut short by Stop/Archive, or a session replaced in the channel, gets no 'result':
  // close its compact status line here so the next turn starts a fresh one
  sessionManager.on('stopped', (channelId: string) => {
    clearTurnText(channelId);
    void finishCompact(channelId, false);
  });
  sessionManager.on('session_start', (channelId: string) => {
    clearTurnText(channelId);
    void finishCompact(channelId, false);
  });

  sessionManager.on('error', async (channelId: string, _err: unknown) => {
    stopTyping(channelId);
    await finishCompact(channelId, false);

    // Clean up any active handlers on error
    await finalizeStreamsForChannel(channelId);
    const toolHandler = activeToolProgress.get(channelId);
    if (toolHandler) {
      await toolHandler.finalize();
      activeToolProgress.delete(channelId);
    }

    const channel = client.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const textChannel = channel as TextChannel;
    await textChannel.send('An error occurred in this session. The session may have stopped.');
  });
}
