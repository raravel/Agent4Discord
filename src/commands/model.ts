import {
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import { sessionManager } from '../sessions/sessionManager.js';
import { getModelLabel, getModels, isKnownModel, MAX_DISCORD_CHOICES } from '../sessions/modelCatalog.js';
import { loadGuildConfig } from '../guild.js';
import { buildStatusEmbed, COLORS } from '../formatters/embedBuilder.js';

/**
 * Handle `/a4d model <model>` -- change the model for the current session.
 */
export async function handleModel(interaction: ChatInputCommandInteraction): Promise<void> {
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

  // Must be in a session channel
  const channel = interaction.channel as TextChannel;
  if (channel.parentId !== guildConfig.sessionsCategoryId) {
    await interaction.reply({
      content: 'This command can only be used in a session channel under "A4D - Sessions".',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const session = sessionManager.getSession(channel.id);
  if (!session) {
    await interaction.reply({ content: 'No active session in this channel.', flags: MessageFlags.Ephemeral });
    return;
  }

  const model = interaction.options.getString('model', true);

  // Autocomplete allows free text, so reject anything the CLI didn't report
  if (!isKnownModel(model)) {
    await interaction.reply({
      content: `Unknown model \`${model}\`. Pick one from the suggestions.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    await session.query.setModel(model);
  } catch (err) {
    console.error('[model] Failed to set model:', err);
    await interaction.reply({ content: `Failed to change model: ${err}`, flags: MessageFlags.Ephemeral });
    return;
  }

  // Update the pinned status embed
  try {
    const pinned = await channel.messages.fetchPins();
    const statusMsg = pinned.items.find(
      (p) => p.message.author.id === interaction.client.user?.id && p.message.embeds.length > 0,
    )?.message;
    if (statusMsg) {
      const embed = statusMsg.embeds[0];
      const updatedEmbed = buildStatusEmbed({
        status: 'Session Active',
        color: COLORS.IDLE,
        cwd: embed.fields.find((f) => f.name === 'Directory')?.value ?? session.cwd,
        model,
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

  await interaction.reply({ content: `Model changed to **${getModelLabel(model)}**.`, flags: MessageFlags.Ephemeral });
}

/**
 * Suggest models for `/a4d model` from the dynamically fetched list.
 */
export async function handleModelAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const input = interaction.options.getFocused().toLowerCase();
  const choices = getModels()
    .filter((m) => m.value.toLowerCase().includes(input) || m.displayName.toLowerCase().includes(input))
    .slice(0, MAX_DISCORD_CHOICES)
    .map((m) => ({
      name: (m.description ? `${m.displayName} — ${m.description}` : m.displayName).slice(0, 100),
      value: m.value,
    }));
  await interaction.respond(choices);
}
