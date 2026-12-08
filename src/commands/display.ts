import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import { loadGuildConfig } from '../guild.js';
import {
  DISPLAY_MODE_INFO,
  getDefaultDisplayMode,
  getDisplayMode,
  getDisplayOverride,
  isDisplayMode,
  setChannelDisplayMode,
  type DisplayMode,
} from '../sessions/displayMode.js';

const describe = (mode: DisplayMode): string => DISPLAY_MODE_INFO[mode].description.toLowerCase();

/**
 * Handle `/a4d display [mode]` -- show or change how much of each turn this channel posts.
 * `default` clears the channel's override so it follows config.json / A4D_DISPLAY_MODE again.
 */
export async function handleDisplay(interaction: ChatInputCommandInteraction): Promise<void> {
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

  const choice = interaction.options.getString('mode');
  const fallback = getDefaultDisplayMode();

  // No argument: just report the current mode
  if (!choice) {
    const current = getDisplayMode(channel.id);
    const source = getDisplayOverride(channel.id) ? 'set for this channel' : 'bot-wide default';
    await interaction.reply({
      content: `Display mode: **${current}** (${source}): ${describe(current)}.\n` +
        'Change it with `/a4d display mode:focus`, `mode:compact`, `mode:full` or `mode:default`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (choice !== 'default' && !isDisplayMode(choice)) {
    await interaction.reply({ content: `Unknown display mode \`${choice}\`.`, flags: MessageFlags.Ephemeral });
    return;
  }

  const before = getDisplayMode(channel.id);
  try {
    setChannelDisplayMode(guild.id, channel.id, choice === 'default' ? null : choice);
  } catch (err) {
    console.error('[display] Failed to save display mode:', err);
    await interaction.reply({ content: `Failed to change display mode: ${err}`, flags: MessageFlags.Ephemeral });
    return;
  }

  const after = getDisplayMode(channel.id);
  const suffix = choice === 'default' ? ` (following the bot-wide default, **${fallback}**)` : '';
  const verb = before === after ? 'stays' : 'is now';
  // Public, so everyone in the channel knows why the output changed
  await interaction.reply(`Display mode ${verb} **${after}**${suffix}: ${describe(after)}.`);
}
