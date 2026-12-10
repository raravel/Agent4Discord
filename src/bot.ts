import {
  Client,
  GatewayIntentBits,
  Events,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { loadConfig } from './config.js';
import { commands, registerCommands } from './commands/index.js';
import { routeInteraction, routeModalSubmit } from './interactions/index.js';
import { sessionManager } from './sessions/sessionManager.js';
import { setupEventHandlers, getAndClearTurnThreads, startTyping } from './sessions/eventHandler.js';
import { removeSessionFromGuild } from './sessions/sessionStore.js';
import { clearAlwaysAllowed } from './interactions/permissionHandler.js';
import { setupUsageTracker } from './sessions/usageTracker.js';
import { processAttachments } from './utils/attachments.js';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { checkForUpdates } from './utils/updateCheck.js';
import { setupAutoArchive } from './sessions/autoArchive.js';
import { setupModelCatalog } from './sessions/modelCatalog.js';
import { handleModelAutocomplete } from './commands/model.js';
import { handleProfileAutocomplete } from './commands/profile.js';
import { ensureSharedState, getProfiles, parseProfiles, setProfiles } from './profiles.js';
import { forgetChannelDisplayMode, loadDisplayOverrides, setDefaultDisplayMode } from './sessions/displayMode.js';
import { forgetChannelName } from './sessions/channelTitle.js';

export async function startBot(): Promise<void> {
  void checkForUpdates();
  const config = loadConfig();

  setProfiles(parseProfiles(config.profiles));
  ensureSharedState();
  setDefaultDisplayMode(config.displayMode ?? 'focus');
  const profileList = getProfiles();
  if (profileList.length > 1) {
    console.log(`[profiles] ${profileList.map((p) => `${p.name}${p.configDir ? ` (${p.configDir})` : ''}`).join(', ')}`);
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  // --- Ready ---
  client.on(Events.ClientReady, async (readyClient) => {
    console.log(`Ready! Logged in as ${readyClient.user.tag} (${readyClient.guilds.cache.size} guilds)`);

    // Auto-register slash commands for all guilds
    for (const [guildId] of readyClient.guilds.cache) {
      try {
        loadDisplayOverrides(guildId);
      } catch (err) {
        console.error(`Failed to load display modes for guild ${guildId}:`, err);
      }
      try {
        await registerCommands(config.discordClientId, config.discordToken, guildId);
      } catch (err) {
        console.error(`Failed to register commands for guild ${guildId}:`, err);
      }
    }
  });

  // --- Guild join ---
  client.on(Events.GuildCreate, async (guild) => {
    console.log(`Joined guild: ${guild.name} (${guild.id})`);
    try {
      await registerCommands(config.discordClientId, config.discordToken, guild.id);
    } catch (err) {
      console.error(`Failed to register commands for guild ${guild.id}:`, err);
    }
  });

  // --- Interaction handling ---
  client.on(Events.InteractionCreate, async (interaction) => {
    // Slash commands
    if (interaction.isChatInputCommand()) {
      const handler = commands.get(interaction.commandName);
      if (handler) {
        try {
          await handler(interaction as ChatInputCommandInteraction);
        } catch (err) {
          console.error(`Error handling command "${interaction.commandName}":`, err);
          const reply = { content: 'An error occurred while processing the command.', ephemeral: true } as const;
          if (interaction.replied || interaction.deferred) {
            await interaction.followUp(reply);
          } else {
            await interaction.reply(reply);
          }
        }
      }
      return;
    }

    // Autocomplete (/a4d model and /a4d profile)
    if (interaction.isAutocomplete()) {
      try {
        if (interaction.commandName === 'a4d' && interaction.options.getSubcommand() === 'model') {
          await handleModelAutocomplete(interaction);
        } else if (interaction.commandName === 'a4d' && interaction.options.getSubcommand() === 'profile') {
          await handleProfileAutocomplete(interaction);
        }
      } catch (err) {
        console.error('Error handling autocomplete:', err);
      }
      return;
    }

    // Buttons and select menus
    if (interaction.isButton() || interaction.isStringSelectMenu()) {
      try {
        await routeInteraction(interaction);
      } catch (err) {
        console.error(`Error handling interaction "${interaction.customId}":`, err);
      }
      return;
    }

    // Modal submissions
    if (interaction.isModalSubmit()) {
      try {
        await routeModalSubmit(interaction);
      } catch (err) {
        console.error(`Error handling modal "${interaction.customId}":`, err);
      }
      return;
    }
  });

  // --- Message handling ---
  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot) return;

    const session = sessionManager.getSession(message.channelId);
    if (!session) return;

    // Archive previous turn's tool threads
    const prevThreadIds = getAndClearTurnThreads(message.channelId);
    for (const threadId of prevThreadIds) {
      const thread = message.guild?.channels.cache.get(threadId);
      if (thread?.isThread()) {
        thread.setArchived(true).catch(() => {});
      }
    }

    // Add hourglass reaction and start typing indicator
    await message.react('\u23f3').catch(() => {});
    startTyping(message.channel as import('discord.js').TextChannel);

    try {
      // Process attachments if present
      if (message.attachments.size > 0) {
        const attachmentResults = await processAttachments(message.attachments, session.cwd);

        if (attachmentResults.length > 0) {
          const contentBlocks: ContentBlockParam[] = [];

          if (message.content) {
            contentBlocks.push({ type: 'text', text: message.content });
          }

          for (const result of attachmentResults) {
            contentBlocks.push(...result.contentBlocks);
            contentBlocks.push({ type: 'text', text: `[File saved to: ${result.savedPath}]` });
          }

          if (contentBlocks.length === 0) {
            contentBlocks.push({ type: 'text', text: 'User attached file(s).' });
          }

          sessionManager.sendMessage(message.channelId, contentBlocks);
        } else {
          // All attachments failed to process — send text only
          sessionManager.sendMessage(message.channelId, message.content || 'User sent attachments that could not be processed.');
        }
      } else {
        sessionManager.sendMessage(message.channelId, message.content);
      }
    } catch (err) {
      console.error(`[message] Failed to relay message to session:`, err);
      await message.reply('Could not send message to Claude Code session.').catch(() => {});
    }
  });

  // --- Channel delete ---
  client.on(Events.ChannelDelete, async (channel) => {
    if (!channel.isDMBased()) forgetChannelDisplayMode(channel.guildId, channel.id);
    forgetChannelName(channel.id);

    const session = sessionManager.getSession(channel.id);
    if (!session) return;

    console.log(
      `[cleanup] Channel ${channel.id} deleted, cleaning up session ${session.sessionId} (guild: ${session.guildId})`,
    );

    sessionManager.removeSession(channel.id);
    removeSessionFromGuild(session.guildId, channel.id);
    clearAlwaysAllowed(channel.id);
  });

  // Wire up SDK event -> Discord message handlers
  setupEventHandlers(client);

  // Start usage tracker and auto-archive after login so guild cache is populated
  client.once(Events.ClientReady, () => {
    setupUsageTracker(client);
    setupAutoArchive(client);
    setupModelCatalog();
  });

  // Start
  await client.login(config.discordToken);
}
