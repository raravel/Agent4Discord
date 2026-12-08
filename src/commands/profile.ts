import {
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import { sessionManager } from '../sessions/sessionManager.js';
import { saveSessionToGuild } from '../sessions/sessionStore.js';
import { loadGuildConfig } from '../guild.js';
import { buildStatusEmbed, COLORS } from '../formatters/embedBuilder.js';
import { createPermissionCallback } from '../interactions/permissionHandler.js';
import { getProfiles, hasMultipleProfiles, isKnownProfile } from '../profiles.js';
import { MAX_DISCORD_CHOICES } from '../sessions/modelCatalog.js';

/**
 * Handle `/a4d profile <name>` -- restart this channel's session on another Claude account.
 * The conversation continues because every profile shares the same `projects/` history.
 */
export async function handleProfile(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'This command can only be used in a server.', flags: MessageFlags.Ephemeral });
    return;
  }

  const guildConfig = loadGuildConfig(guild.id);
  if (!guildConfig) {
    await interaction.reply({ content: 'A4D is not set up. Run `/a4d init` first.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (!hasMultipleProfiles()) {
    await interaction.reply({
      content: 'No extra profiles configured. Add `"profiles": { "work": "~/.claude-work" }` to `~/.agent4discord/config.json` and restart the bot.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const channel = interaction.channel as TextChannel;
  if (channel.parentId !== guildConfig.sessionsCategoryId) {
    await interaction.reply({
      content: 'This command can only be used in a session channel under "A4D - Sessions".',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const session = sessionManager.getSession(channel.id);
  if (!session || session.state === 'stopped' || session.state === 'archived') {
    await interaction.reply({ content: 'No active session in this channel. Use `/a4d resume` first.', flags: MessageFlags.Ephemeral });
    return;
  }

  const name = interaction.options.getString('name', true);
  if (!isKnownProfile(name)) {
    await interaction.reply({ content: `Unknown profile \`${name}\`. Pick one from the suggestions.`, flags: MessageFlags.Ephemeral });
    return;
  }

  if (name === session.profile) {
    await interaction.reply({ content: `This session already runs on **${name}**.`, flags: MessageFlags.Ephemeral });
    return;
  }

  if (session.state === 'running') {
    await interaction.reply({
      content: 'Claude is still working on this turn. Wait for it to finish (or press Stop) before switching accounts.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!session.sessionId) {
    await interaction.reply({ content: 'Session is still initializing. Try again in a moment.', flags: MessageFlags.Ephemeral });
    return;
  }

  // Read the current model from the status embed so the new process keeps it
  const pinned = await channel.messages.fetchPins().catch(() => null);
  const statusMsg = pinned?.items.find(
    (p) => p.message.author.id === interaction.client.user?.id &&
      p.message.embeds.length > 0 &&
      p.message.embeds[0].fields.some((f) => f.name === 'Session ID'),
  )?.message;
  const embed = statusMsg?.embeds[0];
  const model = embed?.fields.find((f) => f.name === 'Model')?.value || 'opus';
  const previous = session.profile;

  try {
    // resumeSession replaces the map entry; closing the old query afterwards is then a silent no-op
    const next = sessionManager.resumeSession(
      guild.id,
      session.userId,
      channel.id,
      session.sessionId,
      session.cwd,
      model,
      createPermissionCallback(channel, session.userId),
      interaction.client,
      session.permissionMode,
      name,
      session.effort,
    );
    next.totalCostUsd = session.totalCostUsd;
    next.state = 'idle';
    session.query.close();
    session.state = 'stopped';

    saveSessionToGuild(guild.id, channel.id, next.sessionId, next.cwd, next.userId, name);

    if (statusMsg && embed) {
      await statusMsg.edit({
        embeds: [buildStatusEmbed({
          status: 'Session Active',
          color: COLORS.IDLE,
          cwd: embed.fields.find((f) => f.name === 'Directory')?.value ?? next.cwd,
          model,
          sessionId: next.sessionId,
          costUsd: next.totalCostUsd,
          startedAt: embed.fields.find((f) => f.name === 'Started')?.value ?? session.createdAt,
          permissionMode: next.permissionMode,
          profile: name,
          effort: next.effort,
        })],
      }).catch(() => {});
    }
  } catch (err) {
    console.error('[profile] Failed to switch profile:', err);
    await interaction.reply({ content: `Failed to switch profile: ${err}`, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.reply(`Switched Claude account **${previous}** → **${name}**. The conversation continues from here.`);
}

/** Suggest configured profile names for `/a4d profile`. */
export async function handleProfileAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const input = interaction.options.getFocused().toLowerCase();
  const choices = getProfiles()
    .filter((p) => p.name.toLowerCase().includes(input))
    .slice(0, MAX_DISCORD_CHOICES)
    .map((p) => ({ name: p.name, value: p.name }));
  await interaction.respond(choices);
}
