// Session lifecycle -- AGE-016
import fs from 'node:fs';
import nodePath from 'node:path';
import { EventEmitter } from 'node:events';
import {
  query,
  type CanUseTool,
  type EffortLevel,
  type PermissionMode,
  type Query,
  type SDKUserMessage,
  type SDKAssistantMessage,
  type SDKResultMessage,
  type SDKSystemMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { AttachmentBuilder, GuildPremiumTier, type Client, type TextChannel } from 'discord.js';
import { resolvePlugins } from '../utils/plugins.js';
import { getClaudeExecutable } from '../utils/claudeCli.js';
import { createDiscordToolServer, getUploadLimit } from '../tools/discordTools.js';
import { profileEnv, resolveProfileName } from '../profiles.js';

export type SessionState = 'idle' | 'running' | 'stopped' | 'archived';

export interface ActiveSession {
  query: Query;
  channelId: string;
  guildId: string;
  userId: string;
  sessionId: string;
  cwd: string;
  state: SessionState;
  permissionMode: PermissionMode;
  /** Claude account profile the CLI process runs under. */
  profile: string;
  /** Reasoning effort; undefined means the model's default. */
  effort?: EffortLevel;
  totalCostUsd: number;
  createdAt: string;
  resolveNext: ((msg: SDKUserMessage) => void) | null;
  abortController: AbortController;
}

type ResumeArgs = [
  guildId: string,
  userId: string,
  channelId: string,
  sessionId: string,
  cwd: string,
  model?: string,
  canUseTool?: CanUseTool,
  client?: Client,
  permissionMode?: PermissionMode,
  profile?: string,
  effort?: EffortLevel,
];

class SessionManager extends EventEmitter {
  private sessions = new Map<string, ActiveSession>();

  createSession(
    guildId: string,
    userId: string,
    channelId: string,
    cwd: string,
    model?: string,
    canUseTool?: CanUseTool,
    client?: Client,
    permissionMode?: PermissionMode,
    profile?: string,
    effort?: EffortLevel,
  ): ActiveSession {
    const profileName = resolveProfileName(profile);
    const env = profileEnv(profileName);
    const controller = new AbortController();

    let resolveNext: ((msg: SDKUserMessage) => void) | null = null;

    async function* messageStream(): AsyncGenerator<SDKUserMessage> {
      while (true) {
        const msg = await new Promise<SDKUserMessage>((resolve) => {
          resolveNext = resolve;
        });
        yield msg;
      }
    }

    const plugins = resolvePlugins();

    // Build MCP servers (discord tool for file attachment)
    const mcpServers: Record<string, ReturnType<typeof createDiscordToolServer>> = {};
    const allowedTools: string[] = [];

    if (client) {
      mcpServers.discord = createDiscordToolServer(
        this._buildSendFile(client, channelId, guildId),
      );
      allowedTools.push('mcp__discord__attach_file');
    }

    const q = query({
      prompt: messageStream(),
      options: {
        cwd,
        model: model || 'opus',
        pathToClaudeCodeExecutable: getClaudeExecutable(),
        permissionMode: permissionMode === 'plan' ? 'plan' : 'default',
        includePartialMessages: true,
        abortController: controller,
        canUseTool,
        plugins,
        ...(effort && { effort }),
        ...(env && { env }),
        ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
        ...(allowedTools.length > 0 && { allowedTools }),
      },
    });

    const session: ActiveSession = {
      query: q,
      channelId,
      guildId,
      userId,
      sessionId: '',
      cwd,
      state: 'running',
      permissionMode: permissionMode ?? 'default',
      profile: profileName,
      ...(effort && { effort }),
      totalCostUsd: 0,
      createdAt: new Date().toISOString(),
      resolveNext: null,
      abortController: controller,
    };

    // Wire up resolveNext -- the generator captures the outer variable,
    // but ActiveSession needs its own reference so sendMessage can call it.
    // Because the generator closure mutates the local `resolveNext`, we
    // need a proxy that always reads the latest value.
    Object.defineProperty(session, 'resolveNext', {
      get: () => resolveNext,
      set: (v: ((msg: SDKUserMessage) => void) | null) => {
        resolveNext = v;
      },
      enumerable: true,
      configurable: true,
    });

    this.attachSession(session);
    void this._processEvents(session);
    return session;
  }

  /** Resume a session and make it the channel's session right away. */
  resumeSession(...args: ResumeArgs): ActiveSession {
    return this._resume(true, ...args);
  }

  /**
   * Resume a session without making it the channel's session yet: its CLI starts, but messages
   * keep going to the current session and a startup failure is not reported to the channel.
   * Call attachSession once it is known to work.
   */
  resumeDetached(...args: ResumeArgs): ActiveSession {
    return this._resume(false, ...args);
  }

  /** Make `session` its channel's session. Per-turn UI state of the previous one is cleared. */
  attachSession(session: ActiveSession): void {
    this.emit('session_start', session.channelId);
    this.sessions.set(session.channelId, session);
  }

  private _resume(
    register: boolean,
    guildId: string,
    userId: string,
    channelId: string,
    sessionId: string,
    cwd: string,
    model?: string,
    canUseTool?: CanUseTool,
    client?: Client,
    permissionMode?: PermissionMode,
    profile?: string,
    effort?: EffortLevel,
  ): ActiveSession {
    const profileName = resolveProfileName(profile);
    const env = profileEnv(profileName);
    const controller = new AbortController();

    let resolveNext: ((msg: SDKUserMessage) => void) | null = null;

    async function* messageStream(): AsyncGenerator<SDKUserMessage> {
      while (true) {
        const msg = await new Promise<SDKUserMessage>((resolve) => {
          resolveNext = resolve;
        });
        yield msg;
      }
    }

    const plugins = resolvePlugins();

    // Build MCP servers (discord tool for file attachment)
    const mcpServers: Record<string, ReturnType<typeof createDiscordToolServer>> = {};
    const allowedTools: string[] = [];

    if (client) {
      mcpServers.discord = createDiscordToolServer(
        this._buildSendFile(client, channelId, guildId),
      );
      allowedTools.push('mcp__discord__attach_file');
    }

    const q = query({
      prompt: messageStream(),
      options: {
        cwd,
        model: model || 'opus',
        pathToClaudeCodeExecutable: getClaudeExecutable(),
        permissionMode: permissionMode === 'plan' ? 'plan' : 'default',
        includePartialMessages: true,
        abortController: controller,
        resume: sessionId,
        canUseTool,
        plugins,
        ...(effort && { effort }),
        ...(env && { env }),
        ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
        ...(allowedTools.length > 0 && { allowedTools }),
      },
    });

    const session: ActiveSession = {
      query: q,
      channelId,
      guildId,
      userId,
      sessionId,
      cwd,
      state: 'running',
      permissionMode: permissionMode ?? 'default',
      profile: profileName,
      ...(effort && { effort }),
      totalCostUsd: 0,
      createdAt: new Date().toISOString(),
      resolveNext: null,
      abortController: controller,
    };

    Object.defineProperty(session, 'resolveNext', {
      get: () => resolveNext,
      set: (v: ((msg: SDKUserMessage) => void) | null) => {
        resolveNext = v;
      },
      enumerable: true,
      configurable: true,
    });

    if (register) this.attachSession(session);
    void this._processEvents(session);
    return session;
  }

  sendMessage(channelId: string, content: string | ContentBlockParam[]): void {
    const session = this.sessions.get(channelId);
    if (!session) {
      throw new Error(`No session found for channel ${channelId}`);
    }
    if (session.state === 'stopped' || session.state === 'archived') {
      throw new Error(`Session for channel ${channelId} is ${session.state}`);
    }
    session.state = 'running';
    if (session.resolveNext) {
      session.resolveNext({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
      } as SDKUserMessage);
    }
  }

  getSession(channelId: string): ActiveSession | null {
    return this.sessions.get(channelId) ?? null;
  }

  stopSession(channelId: string): void {
    const session = this.sessions.get(channelId);
    if (!session) return;
    session.query.close();
    session.state = 'stopped';
    // A closed query emits neither 'result' nor (always) 'error', so say it explicitly
    this.emit('stopped', channelId);
  }

  removeSession(channelId: string): void {
    const session = this.sessions.get(channelId);
    if (!session) return;
    if (session.state !== 'stopped' && session.state !== 'archived') {
      this.stopSession(channelId);
    }
    this.sessions.delete(channelId);
  }

  getAllSessions(): ActiveSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Count sessions that are still live (idle or running) for a user in a guild.
   * Stopped/archived sessions may linger in the map (e.g. so the channel can be
   * resumed) and must not count toward the concurrent session limit.
   */
  countLiveSessions(userId: string, guildId: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (
        s.userId === userId &&
        s.guildId === guildId &&
        s.state !== 'stopped' &&
        s.state !== 'archived'
      ) {
        count++;
      }
    }
    return count;
  }

  private _buildSendFile(client: Client, channelId: string, guildId: string) {
    return async (filePath: string, filename?: string): Promise<string> => {
      // Validate file exists
      const stats = await fs.promises.stat(filePath);

      // Check size against guild premium tier
      const guild = client.guilds.cache.get(guildId);
      const limit = getUploadLimit(guild?.premiumTier ?? GuildPremiumTier.None);

      if (stats.size > limit) {
        throw new Error(
          `File too large (${formatSize(stats.size)}). Server upload limit: ${formatSize(limit)}`,
        );
      }

      // Read file and send to channel
      const buffer = await fs.promises.readFile(filePath);
      const displayName = filename || nodePath.basename(filePath);
      const attachment = new AttachmentBuilder(buffer, { name: displayName });

      const channel = client.channels.cache.get(channelId) as TextChannel | undefined;
      if (!channel?.isTextBased()) {
        throw new Error('Session channel not found or is not a text channel');
      }

      await channel.send({ files: [attachment] });

      return `File "${displayName}" (${formatSize(stats.size)}) sent to Discord successfully.`;
    };
  }

  private async _processEvents(session: ActiveSession): Promise<void> {
    try {
      for await (const msg of session.query) {
        // Log all non-stream messages for debugging
        if (msg.type !== 'stream_event' && msg.type !== 'tool_progress') {
          console.log(`[sdk:${msg.type}]`, JSON.stringify(msg, null, 2).slice(0, 500));
        }

        switch (msg.type) {
          case 'system': {
            const sysMsg = msg as SDKSystemMessage;
            if (sysMsg.subtype === 'init' && sysMsg.session_id) {
              session.sessionId = sysMsg.session_id;
            }
            if ((sysMsg as any).subtype === 'local_command_output') {
              this.emit('local_command_output', session.channelId, (sysMsg as any).content);
            }
            session.state = 'idle';
            break;
          }
          case 'assistant': {
            this.emit('assistant', session.channelId, msg as SDKAssistantMessage);
            break;
          }
          case 'user': {
            this.emit('user', session.channelId, msg as SDKUserMessage);
            break;
          }
          case 'result': {
            const resultMsg = msg as SDKResultMessage;
            console.log(`[sdk:result] subtype=${resultMsg.subtype}, cost=$${resultMsg.total_cost_usd}`);
            session.totalCostUsd = resultMsg.total_cost_usd ?? session.totalCostUsd;
            session.state = 'idle';
            this.emit('result', session.channelId, resultMsg);
            break;
          }
          case 'stream_event':
            this.emit('stream_event', session.channelId, msg);
            break;
          case 'tool_progress':
            this.emit('tool_progress', session.channelId, msg);
            break;
          default: {
            // Handle rate_limit_event
            const anyMsg = msg as any;
            if (anyMsg.type === 'rate_limit_event' && anyMsg.rate_limit_info) {
              console.log('[sdk:rate_limit]', JSON.stringify(anyMsg.rate_limit_info));
              this.emit('rate_limit', session.guildId, anyMsg.rate_limit_info, session.profile);
            }
            break;
          }
        }
      }
    } catch (err) {
      console.error(
        `[session] Event processing error for channel ${session.channelId}:`,
        err,
      );
      session.state = 'stopped';
      // A session that is not (or no longer) the channel's -- replaced by a profile switch, or a
      // detached one still being checked -- must not report its failure to the channel
      if (this.sessions.get(session.channelId) !== session) return;
      this.emit('error', session.channelId, err);
    }
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export const sessionManager = new SessionManager();
