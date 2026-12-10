import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type MessageActionRowComponentBuilder,
  type ModalActionRowComponentBuilder,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type TextChannel,
} from 'discord.js';
import { listSessions, getSessionMessages, type PermissionMode, type SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { EFFORT_LABELS, effortLabel, isEffortLevel, type EffortLevel } from '../sessions/effort.js';
import { getDefaultModel, getEffortLevels, getModelLabel, getModels, MAX_DISCORD_CHOICES } from '../sessions/modelCatalog.js';
import {
  DISPLAY_MODE_INFO,
  DISPLAY_MODES,
  getDefaultDisplayMode,
  isDisplayMode,
  setChannelDisplayMode,
  type DisplayMode,
} from '../sessions/displayMode.js';
import { DEFAULT_PROFILE, defaultClaudeDir, getProfiles, hasMultipleProfiles, resolveProfileName } from '../profiles.js';
import { isPathSafe, listDirectories } from '../utils/filesystem.js';
import { chunkMessage } from '../formatters/chunker.js';
import { loadGuildConfig } from '../guild.js';
import { sessionManager } from '../sessions/sessionManager.js';
import { saveSessionToGuild } from '../sessions/sessionStore.js';
import { syncChannelName } from '../sessions/channelTitle.js';
import { buildStatusEmbed, COLORS } from '../formatters/embedBuilder.js';
import { createPermissionCallback } from './permissionHandler.js';

const HOMEDIR = os.homedir();
const MAX_SELECT_OPTIONS = 25;
const MAX_LABEL_LENGTH = 95;
const MAX_VALUE_LENGTH = 100;

/**
 * Temporary store mapping userId -> current browser path, used to pass state
 * from the "Create Directory" button press to the subsequent modal submit.
 * Discord modals don't have access to the parent message embed, and the path
 * can exceed the 100-char customId limit, so we store it here.
 */
const createDirPathStore = new Map<string, string>();

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

interface FooterState {
  path: string;
  page: number;
  mode?: 'browse' | 'resume';
  selectedSessionId?: string;
}

function parseFooterState(interaction: ButtonInteraction | StringSelectMenuInteraction): FooterState {
  const text = interaction.message.embeds[0]?.footer?.text ?? '';

  // New format: "path | pN" or "path | pN | mode:resume | sid:xxx"
  const pipeIdx = text.lastIndexOf(' | p');
  if (pipeIdx !== -1) {
    const pathPart = text.slice(0, pipeIdx);
    const rest = text.slice(pipeIdx + 4); // after " | p"
    const segments = rest.split(' | ');
    const page = parseInt(segments[0], 10) || 0;
    let mode: 'browse' | 'resume' | undefined;
    let selectedSessionId: string | undefined;
    for (const seg of segments) {
      if (seg.startsWith('mode:')) mode = seg.slice(5) as 'browse' | 'resume';
      if (seg.startsWith('sid:')) selectedSessionId = seg.slice(4);
    }
    return { path: pathPart, page, mode, selectedSessionId };
  }

  // Legacy JSON format
  try {
    const parsed = JSON.parse(text) as FooterState;
    if (typeof parsed.path === 'string') {
      return {
        path: parsed.path,
        page: typeof parsed.page === 'number' ? parsed.page : 0,
        mode: parsed.mode,
        selectedSessionId: parsed.selectedSessionId,
      };
    }
  } catch {
    // ignore
  }

  return { path: HOMEDIR, page: 0 };
}

export function displayPath(fullPath: string): string {
  if (fullPath === HOMEDIR) return '~';
  if (fullPath.startsWith(HOMEDIR + path.sep)) {
    return '~' + fullPath.slice(HOMEDIR.length).replaceAll('\\', '/');
  }
  return fullPath;
}

// ---------------------------------------------------------------------------
// Build browser message
// ---------------------------------------------------------------------------

/**
 * Build the directory browser message with embed, select menu, and buttons.
 */
export async function buildBrowserMessage(
  dirPath: string,
  page = 0,
): Promise<{ embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] }> {
  const resolvedPath = path.resolve(dirPath);

  // Embed -- footer encodes state as "path | pN"
  const embed = new EmbedBuilder()
    .setTitle('Select Working Directory')
    .setDescription(resolvedPath)
    .setFooter({ text: `${resolvedPath} | p${page}` })
    .setColor(0x5865f2);

  // Fetch subdirectories
  let dirs: string[];
  try {
    dirs = await listDirectories(resolvedPath);
  } catch {
    dirs = [];
  }

  // Build select menu
  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('a4d:dir:browse')
    .setPlaceholder('Select a directory...');

  if (dirs.length === 0) {
    selectMenu.addOptions({
      label: 'No subdirectories',
      value: '_none',
      default: true,
    });
    selectMenu.setDisabled(true);
  } else {
    const pagedDirs = dirs.slice(page * MAX_SELECT_OPTIONS, (page + 1) * MAX_SELECT_OPTIONS);
    for (const dir of pagedDirs) {
      const fullPath = path.join(resolvedPath, dir);
      const label = dir.length > MAX_LABEL_LENGTH ? dir.slice(0, MAX_LABEL_LENGTH) : dir;
      const value = fullPath.length > MAX_VALUE_LENGTH ? fullPath.slice(0, MAX_VALUE_LENGTH) : fullPath;
      selectMenu.addOptions({ label, value });
    }
  }

  const selectRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(selectMenu);

  // Buttons
  const atRoot = path.dirname(resolvedPath) === resolvedPath;

  const parentButton = new ButtonBuilder()
    .setCustomId('a4d:dir:parent')
    .setLabel('Parent')
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(atRoot);

  const startButton = new ButtonBuilder()
    .setCustomId('a4d:dir:start')
    .setLabel('Session Start')
    .setStyle(ButtonStyle.Success);

  const resumeButton = new ButtonBuilder()
    .setCustomId('a4d:dir:resume')
    .setLabel('Resume Session')
    .setStyle(ButtonStyle.Primary);

  const createButton = new ButtonBuilder()
    .setCustomId('a4d:dir:create')
    .setLabel('Create')
    .setStyle(ButtonStyle.Secondary)
    .setEmoji('\uD83D\uDCC1');

  const cancelButton = new ButtonBuilder()
    .setCustomId('a4d:dir:cancel')
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Danger);

  const buttonRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    parentButton,
    startButton,
    resumeButton,
    createButton,
    cancelButton,
  );

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [selectRow, buttonRow];

  // Pagination row (only when >25 directories)
  const totalPages = Math.max(1, Math.ceil(dirs.length / MAX_SELECT_OPTIONS));
  if (totalPages > 1) {
    const prevButton = new ButtonBuilder()
      .setCustomId('a4d:dir:prev')
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0);

    const pageInfo = new ButtonBuilder()
      .setCustomId('a4d:dir:pageinfo')
      .setLabel(`Page ${page + 1}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const nextButton = new ButtonBuilder()
      .setCustomId('a4d:dir:next')
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages - 1);

    const paginationRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      prevButton,
      pageInfo,
      nextButton,
    );

    components.push(paginationRow);
  }

  return { embeds: [embed], components };
}

// ---------------------------------------------------------------------------
// Interaction handlers
// ---------------------------------------------------------------------------

/**
 * Handle directory selection from the StringSelectMenu.
 */
export async function handleDirectoryBrowse(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!selected || selected === '_none') return;

  if (!isPathSafe(selected)) {
    await interaction.reply({ content: 'Invalid directory path.', ephemeral: true });
    return;
  }

  const message = await buildBrowserMessage(selected);
  await interaction.update(message);
}

/**
 * Handle the "Parent" button -- navigate to the parent directory.
 */
export async function handleDirectoryParent(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const parent = path.dirname(state.path);

  if (parent === state.path) {
    // Already at filesystem root
    await interaction.deferUpdate();
    return;
  }

  const message = await buildBrowserMessage(parent);
  await interaction.update(message);
}

/**
 * Handle the "Cancel" button -- reset to home directory.
 */
export async function handleDirectoryCancel(interaction: ButtonInteraction): Promise<void> {
  const message = await buildBrowserMessage(HOMEDIR);
  await interaction.update(message);
}

/**
 * Handle the "Previous" pagination button.
 */
export async function handleDirectoryPrev(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const newPage = Math.max(0, state.page - 1);
  const message = await buildBrowserMessage(state.path, newPage);
  await interaction.update(message);
}

/**
 * Handle the "Next" pagination button.
 */
export async function handleDirectoryNext(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const message = await buildBrowserMessage(state.path, state.page + 1);
  await interaction.update(message);
}

/**
 * Handle the "Create" button -- show a modal for creating a new directory.
 */
export async function handleCreateDir(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);

  // Store current path so the modal submit handler can retrieve it
  createDirPathStore.set(interaction.user.id, state.path);

  const modal = new ModalBuilder()
    .setCustomId('a4d:dir:create-modal')
    .setTitle('Create Directory');

  const nameInput = new TextInputBuilder()
    .setCustomId('dirname')
    .setLabel('Directory Name')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('my-project')
    .setRequired(true)
    .setMaxLength(255);

  modal.addComponents(
    new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(nameInput),
  );

  await interaction.showModal(modal);
}

/**
 * Handle the modal submit for creating a new directory.
 */
export async function handleCreateDirSubmit(interaction: ModalSubmitInteraction): Promise<void> {
  const dirname = interaction.fields.getTextInputValue('dirname');
  const currentPath = createDirPathStore.get(interaction.user.id);

  if (!currentPath) {
    await interaction.reply({ content: 'Could not determine the current directory. Please try again.', ephemeral: true });
    return;
  }

  // Clean up the stored path
  createDirPathStore.delete(interaction.user.id);

  // Validate directory name: only alphanumeric, dots, hyphens, underscores
  if (!/^[a-zA-Z0-9._-]+$/.test(dirname)) {
    await interaction.reply({ content: 'Invalid directory name. Only letters, numbers, dots, hyphens, and underscores are allowed.', ephemeral: true });
    return;
  }

  const newPath = path.join(currentPath, dirname);

  try {
    fs.mkdirSync(newPath, { recursive: true });
  } catch (err) {
    console.error('[create-dir] Failed to create directory:', err);
    await interaction.reply({ content: 'Failed to create directory. Check file system permissions.', ephemeral: true });
    return;
  }

  // Refresh the browser to show the new directory
  const browserMsg = await buildBrowserMessage(currentPath);

  if (interaction.isFromMessage()) {
    await interaction.update(browserMsg);
  } else {
    await interaction.reply({ content: `Created directory **${dirname}**.`, ephemeral: true });
  }
}

const MAX_SESSIONS_PER_USER = 3;

/**
 * Handle the "Session Start" button -- show ephemeral model selection message.
 */
export async function handleSessionStart(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const guild = interaction.guild;

  if (!guild) {
    await interaction.reply({ content: 'This can only be used in a server.', ephemeral: true });
    return;
  }

  const guildConfig = loadGuildConfig(guild.id);
  if (!guildConfig) {
    await interaction.reply({ content: 'A4D is not set up in this server. Run `/a4d init` first.', ephemeral: true });
    return;
  }

  // Enforce concurrent session limit
  const liveCount = sessionManager.countLiveSessions(interaction.user.id, guild.id);
  if (liveCount >= MAX_SESSIONS_PER_USER) {
    await interaction.reply({
      content: `You already have ${MAX_SESSIONS_PER_USER} active sessions. Stop one before starting a new one.`,
      ephemeral: true,
    });
    return;
  }

  // Show ephemeral model picker instead of immediately creating the session
  await interaction.reply({
    ...buildStartPicker({
      cwd: state.path,
      model: getDefaultModel(),
      perm: 'default',
      profile: DEFAULT_PROFILE,
      effort: '',
      display: getDefaultDisplayMode(),
    }),
    ephemeral: true,
  });
}

const PERM_LABELS: Record<string, string> = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  bypassPermissions: 'Bypass Permissions',
  plan: 'Plan Mode',
};

const VALID_PERMS: PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk'];

export interface StartPickerState {
  cwd: string;
  model: string;
  perm: PermissionMode;
  profile: string;
  /** '' = the model's default effort. */
  effort: EffortLevel | '';
  display: DisplayMode;
}

type PickerRow = ActionRowBuilder<MessageActionRowComponentBuilder>;
/** Discord's limit on component rows in one message. */
const MAX_PICKER_ROWS = 5;

function pickerRow(...components: MessageActionRowComponentBuilder[]): PickerRow {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...components);
}

/**
 * Build the ephemeral session start picker. All choices live in the embed footer so each
 * interaction can rebuild the picker without server-side state.
 * Discord allows at most 5 component rows. The display mode gets its own select menu when a row is
 * free; only when model, effort, permissions and account fill four rows does it fall back to a
 * button next to Start/Cancel that cycles through the modes.
 */
export function buildStartPicker(state: StartPickerState): {
  embeds: EmbedBuilder[];
  components: PickerRow[];
} {
  const effortLevels = getEffortLevels(state.model);
  const rows: PickerRow[] = [pickerRow(buildModelSelectMenu(state.model))];
  const lines = [
    'Choose how this session runs.',
    `Model: **${getModelLabel(state.model)}**`,
  ];

  if (effortLevels.length > 0) {
    rows.push(pickerRow(buildEffortSelectMenu(effortLevels, state.effort)));
    lines.push(`Effort: **${effortLabel(state.effort)}**`);
  }

  rows.push(pickerRow(buildPermSelectMenu(state.perm)));
  lines.push(`Permissions: **${PERM_LABELS[state.perm] ?? state.perm}**`);

  if (hasMultipleProfiles()) {
    rows.push(pickerRow(buildProfileSelectMenu(state.profile)));
    lines.push(`Account: **${state.profile}**`);
  }

  const display = DISPLAY_MODE_INFO[state.display];
  // One row stays for the buttons
  const displayAsMenu = rows.length < MAX_PICKER_ROWS - 1;
  if (displayAsMenu) {
    rows.push(pickerRow(buildDisplaySelectMenu(state.display)));
    lines.push(`Display: **${display.label}** (${display.description.toLowerCase()})`);
  } else {
    lines.push(`Display: **${display.label}** (${display.description.toLowerCase()}). Press the Display button to switch.`);
  }

  const buttons = [
    new ButtonBuilder().setCustomId('a4d:model:confirm').setLabel('Start Session').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('a4d:model:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  ];
  if (!displayAsMenu) {
    buttons.push(
      new ButtonBuilder().setCustomId('a4d:display-mode:cycle').setLabel(`Display: ${display.label}`).setEmoji('🔁').setStyle(ButtonStyle.Primary),
    );
  }
  rows.push(pickerRow(...buttons));

  const footer = [
    state.cwd,
    `model:${state.model}`,
    `perm:${state.perm}`,
    `profile:${state.profile}`,
    `effort:${state.effort || 'default'}`,
    `display:${state.display}`,
  ].join(' | ');

  const embed = new EmbedBuilder()
    .setTitle('Start Session')
    .setDescription(lines.join('\n'))
    .setFooter({ text: footer })
    .setColor(0x5865f2);

  return { embeds: [embed], components: rows };
}

function buildProfileSelectMenu(selectedProfile: string): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId('a4d:profile:select')
    .setPlaceholder('Claude account...')
    .addOptions(
      getProfiles().slice(0, MAX_DISCORD_CHOICES).map((p) => ({
        label: p.name,
        value: p.name,
        description: (p.configDir ? displayPath(p.configDir) : displayPath(defaultClaudeDir())).slice(0, 100),
        default: p.name === selectedProfile,
      })),
    );
}

function buildDisplaySelectMenu(selected: DisplayMode): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId('a4d:display-mode:select')
    .setPlaceholder('Display mode...')
    .addOptions(
      DISPLAY_MODES.map((mode) => ({
        label: DISPLAY_MODE_INFO[mode].label,
        value: mode,
        description: DISPLAY_MODE_INFO[mode].description.slice(0, 100),
        default: mode === selected,
      })),
    );
}

function buildEffortSelectMenu(levels: EffortLevel[], selected: EffortLevel | ''): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId('a4d:effort:select')
    .setPlaceholder('Effort...')
    .addOptions(
      { label: 'Default effort', value: 'default', description: "Use the model's default", default: !selected },
      ...levels.map((level) => ({
        label: `${EFFORT_LABELS[level]} effort`,
        value: level,
        default: level === selected,
      })),
    );
}

// ---------------------------------------------------------------------------
// Start picker footer parser
// ---------------------------------------------------------------------------

function parseStartPicker(interaction: ButtonInteraction | StringSelectMenuInteraction): StartPickerState {
  const text = interaction.message.embeds[0]?.footer?.text ?? '';
  const [cwd, ...parts] = text.split(' | ');
  const state: StartPickerState = {
    cwd: cwd || os.homedir(),
    model: 'opus',
    perm: 'default',
    profile: DEFAULT_PROFILE,
    effort: '',
    display: getDefaultDisplayMode(),
  };
  for (const part of parts) {
    const sep = part.indexOf(':');
    const key = part.slice(0, sep);
    const value = part.slice(sep + 1);
    if (key === 'model') state.model = value;
    else if (key === 'profile') state.profile = resolveProfileName(value);
    else if (key === 'perm' && VALID_PERMS.includes(value as PermissionMode)) state.perm = value as PermissionMode;
    else if (key === 'effort' && isEffortLevel(value)) state.effort = value;
    else if (key === 'display' && isDisplayMode(value)) state.display = value;
  }
  return state;
}

// ---------------------------------------------------------------------------
// Start picker handlers
// ---------------------------------------------------------------------------

/**
 * Handle model select menu. Drops the chosen effort if the new model does not offer it.
 */
export async function handleModelSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!selected) return;

  const state = parseStartPicker(interaction);
  const effort = state.effort && getEffortLevels(selected).includes(state.effort) ? state.effort : '';
  await interaction.update(buildStartPicker({ ...state, model: selected, effort }));
}

/**
 * Handle effort select menu ('default' = the model's default effort).
 */
export async function handleEffortSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!selected) return;

  const state = parseStartPicker(interaction);
  const effort = isEffortLevel(selected) ? selected : '';
  await interaction.update(buildStartPicker({ ...state, effort }));
}

/**
 * Handle profile select menu -- update the embed footer with the chosen Claude account.
 */
export async function handleProfileSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!selected) return;

  const state = parseStartPicker(interaction);
  await interaction.update(buildStartPicker({ ...state, profile: resolveProfileName(selected) }));
}

/**
 * Handle the Display select menu (shown when the picker has a free row).
 */
export async function handleDisplayModeSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!isDisplayMode(selected)) return;

  const state = parseStartPicker(interaction);
  await interaction.update(buildStartPicker({ ...state, display: selected }));
}

/**
 * Handle the Display button (shown when all picker rows are taken) -- cycle focus → compact → full.
 */
export async function handleDisplayModeCycle(interaction: ButtonInteraction): Promise<void> {
  const state = parseStartPicker(interaction);
  const next = DISPLAY_MODES[(DISPLAY_MODES.indexOf(state.display) + 1) % DISPLAY_MODES.length];
  await interaction.update(buildStartPicker({ ...state, display: next }));
}

function buildModelSelectMenu(selectedModel: string): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId('a4d:model:select')
    .setPlaceholder('Select a model...')
    .addOptions(
      getModels().slice(0, MAX_DISCORD_CHOICES).map((m) => ({
        label: m.displayName.slice(0, 100),
        value: m.value,
        ...(m.description && { description: m.description.slice(0, 100) }),
        default: m.value === selectedModel,
      })),
    );
}

// ---------------------------------------------------------------------------
// Permission mode helpers
// ---------------------------------------------------------------------------

function buildPermSelectMenu(selectedPerm: string): StringSelectMenuBuilder {
  return new StringSelectMenuBuilder()
    .setCustomId('a4d:perm-mode:select')
    .setPlaceholder('Permission mode...')
    .addOptions(
      { label: 'Default (ask for everything)', value: 'default', default: selectedPerm === 'default' },
      { label: 'Accept Edits (auto-approve file changes)', value: 'acceptEdits', default: selectedPerm === 'acceptEdits' },
      { label: 'Bypass Permissions (auto-approve all)', value: 'bypassPermissions', description: '⚠️ Dangerous', default: selectedPerm === 'bypassPermissions' },
      { label: 'Plan Mode (read-only)', value: 'plan', default: selectedPerm === 'plan' },
    );
}

/**
 * Handle permission mode select menu -- update the embed footer with the chosen mode.
 */
export async function handlePermModeSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const selected = interaction.values[0];
  if (!selected || !VALID_PERMS.includes(selected as PermissionMode)) return;

  const state = parseStartPicker(interaction);
  await interaction.update(buildStartPicker({ ...state, perm: selected as PermissionMode }));
}

/**
 * Handle model confirm button -- create session channel and start a Claude Code session.
 */
export async function handleModelConfirm(interaction: ButtonInteraction): Promise<void> {
  const { cwd: cwdPath, model, perm: permissionMode, profile, effort, display } = parseStartPicker(interaction);
  const guild = interaction.guild;

  if (!guild) {
    await interaction.reply({ content: 'This can only be used in a server.', ephemeral: true });
    return;
  }

  const guildConfig = loadGuildConfig(guild.id);
  if (!guildConfig) {
    await interaction.reply({ content: 'A4D is not set up in this server. Run `/a4d init` first.', ephemeral: true });
    return;
  }

  // Re-check concurrent session limit
  const liveCount = sessionManager.countLiveSessions(interaction.user.id, guild.id);
  if (liveCount >= MAX_SESSIONS_PER_USER) {
    await interaction.update({
      content: `You already have ${MAX_SESSIONS_PER_USER} active sessions. Stop one before starting a new one.`,
      embeds: [],
      components: [],
    });
    return;
  }

  // Acknowledge -- channel creation + session start may take >3s
  await interaction.update({
    content: 'Creating session...',
    embeds: [],
    components: [],
  });

  try {
    // Create session channel under Sessions category
    const dirName = path.basename(cwdPath) || 'home';
    const channel = await guild.channels.create({
      name: `a4d-${dirName}`.slice(0, 100).toLowerCase(),
      type: ChannelType.GuildText,
      parent: guildConfig.sessionsCategoryId,
    });

    // Only store a channel override when it differs, so the channel keeps following the default
    if (display !== getDefaultDisplayMode()) {
      try {
        setChannelDisplayMode(guild.id, channel.id, display);
      } catch (err) {
        console.error('[session-start] Failed to save display mode:', err);
      }
    }

    // Start Claude Code session with the selected model, effort and permission mode
    const session = sessionManager.createSession(
      guild.id,
      interaction.user.id,
      channel.id,
      cwdPath,
      model,
      createPermissionCallback(channel as TextChannel, interaction.user.id),
      interaction.client,
      permissionMode,
      profile,
      effort || undefined,
    );

    // Persist to guild config
    saveSessionToGuild(guild.id, channel.id, session.sessionId || '', cwdPath, interaction.user.id, profile);

    // Post and pin status embed with controls
    const statusEmbed = buildStatusEmbed({
      status: 'Session Active',
      color: COLORS.IDLE,
      cwd: displayPath(cwdPath),
      model,
      sessionId: session.sessionId || 'pending',
      costUsd: 0,
      startedAt: new Date().toISOString(),
      permissionMode,
      profile,
      effort: effort || undefined,
    });

    const statusMsg = await channel.send({ embeds: [statusEmbed] });
    await statusMsg.pin().catch((err) => console.warn('[session] Failed to pin status embed:', err.message));

    // Update the ephemeral message with a link to the new channel
    await interaction.editReply({
      content: `Session started in <#${channel.id}>. Use \`/a4d close\` to end and delete the channel.`,
    });

    // Auto-delete after 60 seconds
    setTimeout(async () => {
      try { await interaction.deleteReply(); } catch { /* already deleted */ }
    }, 60_000);
  } catch (err) {
    console.error('[session-start] Failed to create session:', err);
    await interaction.editReply({
      content: 'Failed to create session. Make sure the bot has permission to create channels.',
    });
  }
}

/**
 * Handle model cancel button -- dismiss the ephemeral model picker.
 */
export async function handleModelCancel(interaction: ButtonInteraction): Promise<void> {
  await interaction.update({ content: 'Cancelled.', embeds: [], components: [] });
}

// ---------------------------------------------------------------------------
// Relative time helper
// ---------------------------------------------------------------------------

function relativeTime(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ---------------------------------------------------------------------------
// Build resume picker message
// ---------------------------------------------------------------------------

function buildResumePickerMessage(
  dirPath: string,
  sessions: SDKSessionInfo[],
  selectedSessionId?: string,
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } {
  const footerState: FooterState = {
    path: dirPath,
    page: 0,
    mode: 'resume',
    selectedSessionId,
  };

  const footerText = selectedSessionId
    ? `${dirPath} | p0 | mode:resume | sid:${selectedSessionId}`
    : `${dirPath} | p0 | mode:resume`;

  const embed = new EmbedBuilder()
    .setTitle('Resume Existing Session')
    .setDescription(`Directory: ${displayPath(dirPath)}`)
    .setFooter({ text: footerText })
    .setColor(0x57f287);

  // Sort by most recent first, limit to 25
  const sorted = [...sessions]
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, MAX_SELECT_OPTIONS);

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('a4d:resume:browse')
    .setPlaceholder('Select a session to resume...');

  for (const sess of sorted) {
    const label = (sess.summary || sess.sessionId).slice(0, MAX_LABEL_LENGTH);
    const description = relativeTime(new Date(sess.lastModified));
    selectMenu.addOptions({
      label,
      description,
      value: sess.sessionId,
      default: sess.sessionId === selectedSessionId,
    });
  }

  const selectRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(selectMenu);

  const backButton = new ButtonBuilder()
    .setCustomId('a4d:resume:back')
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);

  const resumeStartButton = new ButtonBuilder()
    .setCustomId('a4d:resume:start')
    .setLabel('Resume')
    .setStyle(ButtonStyle.Success)
    .setDisabled(!selectedSessionId);

  const buttonRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    backButton,
    resumeStartButton,
  );

  return { embeds: [embed], components: [selectRow, buttonRow] };
}

// ---------------------------------------------------------------------------
// Resume interaction handlers
// ---------------------------------------------------------------------------

/**
 * Handle the "Resume Session" button -- switch to session picker mode.
 */
export async function handleResumeSession(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);

  let sessions: SDKSessionInfo[];
  try {
    sessions = await listSessions({ dir: state.path, limit: MAX_SELECT_OPTIONS });
  } catch (err) {
    console.error('[resume-session] Failed to list sessions:', err);
    sessions = [];
  }

  if (sessions.length === 0) {
    await interaction.reply({ content: 'No existing sessions for this directory.', ephemeral: true });
    return;
  }

  const message = buildResumePickerMessage(state.path, sessions);
  await interaction.update(message);
}

/**
 * Handle session selection from the resume picker StringSelectMenu.
 */
export async function handleResumeBrowse(interaction: StringSelectMenuInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const selectedId = interaction.values[0];
  if (!selectedId) return;

  // Re-list sessions to rebuild the picker with the selection stored in footer
  let sessions: SDKSessionInfo[];
  try {
    sessions = await listSessions({ dir: state.path, limit: MAX_SELECT_OPTIONS });
  } catch (err) {
    console.error('[resume-browse] Failed to list sessions:', err);
    sessions = [];
  }

  if (sessions.length === 0) {
    await interaction.reply({ content: 'No existing sessions for this directory.', ephemeral: true });
    return;
  }

  const message = buildResumePickerMessage(state.path, sessions, selectedId);
  await interaction.update(message);
}

/**
 * Handle the "Back" button in the resume picker -- return to directory browser.
 */
export async function handleResumeBack(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const message = await buildBrowserMessage(state.path);
  await interaction.update(message);
}

/**
 * Handle the "Resume" button in the resume picker -- resume the selected session.
 */
export async function handleResumeStart(interaction: ButtonInteraction): Promise<void> {
  const state = parseFooterState(interaction);
  const guild = interaction.guild;

  if (!state.selectedSessionId) {
    await interaction.reply({ content: 'No session selected. Please select a session first.', ephemeral: true });
    return;
  }

  if (!guild) {
    await interaction.reply({ content: 'This can only be used in a server.', ephemeral: true });
    return;
  }

  const guildConfig = loadGuildConfig(guild.id);
  if (!guildConfig) {
    await interaction.reply({ content: 'A4D is not set up in this server. Run `/a4d init` first.', ephemeral: true });
    return;
  }

  // Enforce concurrent session limit
  const liveCount = sessionManager.countLiveSessions(interaction.user.id, guild.id);
  if (liveCount >= MAX_SESSIONS_PER_USER) {
    await interaction.reply({
      content: `You already have ${MAX_SESSIONS_PER_USER} active sessions. Stop one before resuming another.`,
      ephemeral: true,
    });
    return;
  }

  await interaction.deferUpdate();

  try {
    // Create session channel under Sessions category
    const dirName = path.basename(state.path) || 'home';
    const channel = await guild.channels.create({
      name: `a4d-${dirName}`.slice(0, 100).toLowerCase(),
      type: ChannelType.GuildText,
      parent: guildConfig.sessionsCategoryId,
    });

    // Resume Claude Code session (default permission mode for resumes)
    const session = sessionManager.resumeSession(
      guild.id,
      interaction.user.id,
      channel.id,
      state.selectedSessionId,
      state.path,
      undefined, // model
      createPermissionCallback(channel as TextChannel, interaction.user.id),
      interaction.client,
      'default', // permissionMode
    );

    // Persist to guild config
    saveSessionToGuild(guild.id, channel.id, session.sessionId, state.path, interaction.user.id);
    // The resumed session already has a title: name the channel after it
    void syncChannelName(channel as TextChannel, state.selectedSessionId, state.path, false);

    // Post and pin status embed with controls
    const statusEmbed = buildStatusEmbed({
      status: 'Session Active',
      color: COLORS.IDLE,
      cwd: displayPath(state.path),
      model: 'opus',
      sessionId: session.sessionId || 'pending',
      costUsd: 0,
      startedAt: new Date().toISOString(),
      permissionMode: 'default',
    });

    const statusMsg = await channel.send({ embeds: [statusEmbed] });
    await statusMsg.pin().catch((err) => console.warn('[session] Failed to pin status embed:', err.message));

    // Post previous conversation history
    await postSessionHistory(channel as TextChannel, state.selectedSessionId, state.path);

    // Reset directory browser to home
    const browserMsg = await buildBrowserMessage(HOMEDIR);
    await interaction.editReply(browserMsg);

    // Send followup linking to the new channel
    const followUpMsg = await interaction.followUp({
      content: `Session resumed in <#${channel.id}>`,
      ephemeral: true,
    });

    // Auto-delete after 60 seconds
    setTimeout(async () => {
      try { await followUpMsg.delete(); } catch { /* already deleted */ }
    }, 60_000);
  } catch (err) {
    console.error('[resume-start] Failed to resume session:', err);
    await interaction.followUp({
      content: 'Failed to resume session. Make sure the bot has permission to create channels.',
      ephemeral: true,
    });
  }
}

/**
 * Load and post previous conversation history into a session channel.
 */
const MAX_HISTORY_MESSAGES = 10;

async function postSessionHistory(
  channel: TextChannel,
  sessionId: string,
  cwd: string,
): Promise<void> {
  try {
    const messages = await getSessionMessages(sessionId, { dir: cwd, limit: 50 });
    if (messages.length === 0) return;

    // Keep only the most recent messages so the latest context is visible
    const skipped = Math.max(0, messages.length - MAX_HISTORY_MESSAGES);
    const recent = messages.slice(-MAX_HISTORY_MESSAGES);

    const desc = skipped > 0
      ? `Showing last ${recent.length} of ${messages.length} messages (${skipped} earlier messages omitted).`
      : `Showing ${recent.length} messages from this session.`;

    await channel.send({
      embeds: [new EmbedBuilder()
        .setTitle('Previous Conversation')
        .setDescription(desc)
        .setColor(0x95a5a6)],
    });

    for (const msg of recent) {
      const content = msg.message as { role: string; content: unknown };
      let text = '';

      if (typeof content.content === 'string') {
        text = content.content;
      } else if (Array.isArray(content.content)) {
        text = (content.content as Array<{ type: string; text?: string }>)
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text!)
          .join('\n');
      }

      if (!text) continue;

      const prefix = msg.type === 'user' ? '**You:**' : '**Claude:**';
      const full = `${prefix}\n${text}`;
      const chunks = chunkMessage(full);
      for (const chunk of chunks) {
        await channel.send(chunk);
      }
    }

    await channel.send('---\n*Session resumed. You can continue chatting.*');
  } catch (err) {
    console.error('[history] Failed to load session history:', err);
    await channel.send('*Could not load previous conversation history.*').catch(() => {});
  }
}
