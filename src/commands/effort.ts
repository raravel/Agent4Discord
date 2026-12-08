import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import { sessionManager } from '../sessions/sessionManager.js';
import { getEffortLevels, getModelLabel } from '../sessions/modelCatalog.js';
import { effortLabel, isEffortLevel } from '../sessions/effort.js';
import { loadGuildConfig } from '../guild.js';
import { buildStatusEmbed, COLORS } from '../formatters/embedBuilder.js';

/**
 * Handle `/a4d effort [level]` -- show or change the reasoning effort of this channel's session.
 * Applied live through the SDK's flag settings, so the conversation keeps going; `default` hands
 * the choice back to the model.
 */
export async function handleEffort(interaction: ChatInputCommandInteraction): Promise<void> {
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

  // The session's model lives on the pinned status embed
  const pinned = await channel.messages.fetchPins().catch(() => null);
  const statusMsg = pinned?.items.find(
    (p) => p.message.author.id === interaction.client.user?.id &&
      p.message.embeds.length > 0 &&
      p.message.embeds[0].fields.some((f) => f.name === 'Session ID'),
  )?.message;
  const embed = statusMsg?.embeds[0];
  const model = embed?.fields.find((f) => f.name === 'Model')?.value || 'opus';
  const modelLabel = getModelLabel(model);
  const supported = getEffortLevels(model);

  const choice = interaction.options.getString('level');

  // No argument: report the current effort
  if (!choice) {
    const levels = supported.length > 0 ? supported.join(', ') : 'none (this model has no effort levels)';
    await interaction.reply({
      content: `Effort: **${effortLabel(session.effort)}**. Levels for ${modelLabel}: ${levels}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (choice !== 'default' && !isEffortLevel(choice)) {
    await interaction.reply({ content: `Unknown effort level \`${choice}\`.`, flags: MessageFlags.Ephemeral });
    return;
  }

  const level = choice === 'default' ? undefined : choice;
  if (level && supported.length === 0) {
    await interaction.reply({ content: `${modelLabel} does not support effort levels.`, flags: MessageFlags.Ephemeral });
    return;
  }

  try {
    // null resets the session to the model's default effort
    await session.query.applyFlagSettings({ effortLevel: level ?? null });
  } catch (err) {
    console.error('[effort] Failed to set effort:', err);
    await interaction.reply({ content: `Failed to change effort: ${err}`, flags: MessageFlags.Ephemeral });
    return;
  }
  session.effort = level;

  // The embed is what `/a4d resume` reads the effort back from
  if (statusMsg && embed) {
    await statusMsg.edit({
      embeds: [buildStatusEmbed({
        status: embed.title ?? 'Session Active',
        color: embed.color ?? COLORS.IDLE,
        cwd: embed.fields.find((f) => f.name === 'Directory')?.value ?? session.cwd,
        model,
        sessionId: session.sessionId || 'pending',
        costUsd: session.totalCostUsd,
        startedAt: embed.fields.find((f) => f.name === 'Started')?.value ?? session.createdAt,
        permissionMode: session.permissionMode,
        profile: session.profile,
        effort: session.effort,
      })],
    }).catch(() => {});
  }

  const clamped = level && !supported.includes(level)
    ? ` ${modelLabel} does not list this level, so Claude Code will use the closest one it supports.`
    : '';
  const when = session.state === 'running' ? ' It applies from Claude\'s next request.' : '';
  await interaction.reply({
    content: `Effort changed to **${effortLabel(level)}**.${when}${clamped}`,
    flags: MessageFlags.Ephemeral,
  });
}
