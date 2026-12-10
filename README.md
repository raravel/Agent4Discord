<p align="center">
  <img src="https://raw.githubusercontent.com/raravel/Agent4Discord/main/docs/images/banner.png" alt="Agent4Discord" width="640">
</p>

<p align="center">
  <strong>Remote Claude Code sessions through Discord</strong>
</p>

<p align="center">
  <a href="README.ko.md">한국어</a>
</p>

---

Agent4Discord (A4D) is a self-hosted Discord bot that lets you interact with [Claude Code](https://docs.anthropic.com/en/docs/claude-code) through Discord channels. Each session maps to a dedicated channel, tool calls appear in threads, and permission requests show as interactive buttons.

**Your PC. Your bot. Your Claude Code sessions.**

## How It Works

<p align="center">
  <img src="https://raw.githubusercontent.com/raravel/Agent4Discord/main/docs/images/architecture.png" alt="Architecture" width="640">
</p>

1. You run the bot on your PC with your own Discord bot token
2. `/a4d init` sets up channels in your Discord server
3. Pick a working directory and start a Claude Code session
4. Chat with Claude through Discord — streaming, tool calls, and permissions all work

## Features

- **Directory Browser** — Navigate your filesystem with select menus, buttons, and create directories
- **Session Options** — Choose the model, effort level, permission mode (default, auto-accept edits, full auto, plan) and display mode when starting a session
- **Real-time Streaming** — Live-updating embeds for text output, thinking, and tool progress
- **Tool Call Threads** — Each tool execution gets its own thread with formatted input/output
- **Display Modes** — `focus` (default) posts only Claude's final reply, `compact` adds one live status line, `full` shows everything (per channel)
- **Permission Control** — Allow/Always Allow/Deny buttons for dangerous operations (auto-allow for safe tools)
- **File Attachments** — Send files to Claude via Discord attachments, Claude can send files back
- **Completion Notification** — @mentions you when Claude finishes responding
- **Session Resume** — Resume CLI-created sessions or stopped sessions with `/a4d resume`
- **Usage Tracker** — `#a4d-usage` channel shows session costs, tokens, and rate limits
- **Plugin Support** — Auto-loads your installed Claude Code plugins (skills, hooks)
- **CLI Interop** — Sessions share the same JSONL storage as the CLI

### Directory Browser
![Directory Browser](https://raw.githubusercontent.com/raravel/Agent4Discord/main/docs/images/screenshot-browser.png)

### Session with Streaming
![Session](https://raw.githubusercontent.com/raravel/Agent4Discord/main/docs/images/screenshot-session.png)

### Permission Request
![Permission](https://raw.githubusercontent.com/raravel/Agent4Discord/main/docs/images/screenshot-permission.png)

## Quick Start

### Prerequisites

- **Node.js** >= 20.x
- **Claude Code** authenticated (`claude login` or `ANTHROPIC_API_KEY`)
- **Discord bot token** ([create one here](https://discord.com/developers/applications))

### Setup

```bash
npx agent4discord@latest --setup
```

The setup wizard will:
1. Ask for your Discord bot token
2. Ask for your Client ID
3. Verify Message Content Intent is enabled
4. Generate an invite URL and open it in your browser

### Run

```bash
npx agent4discord@latest
```

### In Discord

1. Run `/a4d init` in your server
2. Go to `#a4d-session` and browse to a directory
3. Click **Session Start**, pick a model, effort, permission mode and display mode, then start chatting

## Commands

| Command | Description |
|---|---|
| `/a4d init` | Set up A4D channels in your server |
| `/a4d resume` | Resume a stopped session in the current channel |
| `/a4d model <opus\|sonnet\|haiku>` | Change model mid-session |
| `/a4d close` | Stop the session and delete the channel |
| `/a4d profile <name>` | Move the session to another Claude account, keeping the conversation |
| `/a4d effort [low\|medium\|high\|xhigh\|max\|default]` | Show or change the session's reasoning effort, keeping the conversation (see [Effort](#effort)) |
| `/a4d display [focus\|compact\|full\|default]` | Show or change this channel's display mode (see [Display modes](#display-modes)) |

## Channel Structure

```
A4D - General
├── #a4d-general      — Status messages
├── #a4d-session      — Directory browser & session start
└── #a4d-usage        — Usage & rate limit tracker

A4D - Sessions
├── #a4d-myproject    — New session channel, until Claude Code titles the session
└── #fix-login-flow   — Renamed after the session's title
```

A session channel starts as `#a4d-<directory>`. Once Claude Code gives the session a title (during the first turn),
the channel is renamed after it, e.g. `#fix-login-flow`, and follows later title changes. Resumed sessions get
their title right away, and forks keep a `-fork` suffix. A channel you rename yourself keeps your name. Discord allows
only two renames per channel every 10 minutes, so the bot renames a channel at most once every 5 minutes.

## Configuration

Config is stored at `~/.agent4discord/config.json`:

```json
{
  "discordToken": "your-bot-token",
  "discordClientId": "your-client-id",
  "claudeModel": "opus",
  "permissionMode": "default",
  "logLevel": "info",
  "displayMode": "focus"
}
```

### Display modes

Each session channel has a display mode that controls how much of a turn it shows:

| Mode | What the channel shows |
|---|---|
| `focus` (default) | Only Claude's final reply for each turn, then the usual `Done.` mention |
| `compact` | The final reply, plus one small status line that updates while Claude works (tool calls, current step, elapsed time). When the turn ends, the line becomes a one-line summary such as `✅ 9 tool calls · 1m 12s · Bash ×3, Edit ×2 · 2 files changed`. A diff thread is still created when files change |
| `full` | Everything: live-streamed text, thinking, a thread per tool call, tool progress and a diff thread |

Permission prompts appear in every mode, because the turn cannot continue without your answer.

- **When starting a session:** pick it from the **Display** menu of the **Session Start** picker. Discord allows only
  five rows in the picker, so when the effort and account menus both appear it becomes a **Display** button next to
  **Start Session** that cycles focus → compact → full.
- **Per channel, later:** run `/a4d display mode:<focus|compact|full>` in a session channel. `mode:default`
  removes the channel's setting so it follows the bot-wide default again. Run `/a4d display` without an option to
  see the current mode. The setting is saved in the guild config, so it survives restarts, `/a4d resume` and `/a4d profile`,
  and `/a4d fork` copies it to the new channel.
- **Bot-wide default:** `"displayMode"` in `config.json` (`focus` when missing), or start the bot with
  `A4D_DISPLAY_MODE=compact` (the environment variable wins). Restart the bot after changing either one.

Switching during a running turn takes effect immediately. Nothing new is opened, and anything already open
(a tool thread, a streaming message) finishes normally.

### Effort

The **Session Start** picker offers the effort levels the selected model supports (low, medium, high, extra high,
max). The picker hides the effort menu for models without effort support. **Default effort** leaves the choice to
the model.

To change it later, run `/a4d effort level:<level>` in the session channel. The conversation continues, and the
new level applies from Claude's next request. `level:default` hands the choice back to the model, and `/a4d effort`
without an option shows the current level and the levels the model supports. If the model does not list the level
you pick, Claude Code uses the closest one it supports.

A non-default effort is shown on the pinned status embed and kept by `/a4d resume`, `/a4d profile` and `/a4d fork`.

### Multiple Claude accounts (profiles)

Each profile runs Claude Code with its own `CLAUDE_CONFIG_DIR`, so it uses its own login:

```json
{
  "profiles": {
    "work": "~/.claude-work"
  }
}
```

1. Log the account in once: `CLAUDE_CONFIG_DIR=~/.claude-work claude`, then `/login`.
2. Restart the bot. The **Start Session** picker gains an account menu (`default` = `~/.claude`).
3. Use `/a4d profile <name>` inside a session channel to continue the same conversation on another account.
   If that account is not logged in, or its Claude Code process does not start, the switch is refused and the session stays where it was.
4. `#a4d-usage` shows one usage card per account (5h / weekly limits), each polled and backed off on its own.

On startup the bot links `projects`, `settings.json`, `CLAUDE.md`, `skills`, `agents`, `commands`
and `plugins` from `~/.claude` into each profile dir (only where missing), so every account shares
session history and settings. Credentials and `.claude.json` (including user-level MCP servers) stay per account.

## Development

```bash
git clone https://github.com/raravel/Agent4Discord.git
cd Agent4Discord
npm install

# Dev mode with auto-reload
npx tsx watch src/cli.ts

# Type check
npx tsc --noEmit
```

## Project Structure

```
src/
├── cli.ts                    # Entry point
├── setup.ts                  # Interactive setup wizard
├── config.ts                 # Config loading (~/.agent4discord/)
├── bot.ts                    # Discord client & event handlers
├── guild.ts                  # Guild config persistence
├── commands/
│   ├── index.ts              # Slash command registry
│   ├── init.ts               # /a4d init
│   ├── resume.ts             # /a4d resume
│   ├── model.ts              # /a4d model
│   └── close.ts              # /a4d close
├── interactions/
│   ├── index.ts              # Interaction router
│   ├── directoryBrowser.ts   # Directory browser UI
│   └── permissionHandler.ts  # Allow/Always Allow/Deny buttons
├── sessions/
│   ├── sessionManager.ts     # SDK query() lifecycle
│   ├── sessionStore.ts       # Session persistence
│   ├── eventHandler.ts       # SDK events → Discord
│   ├── channelTitle.ts       # Session channel follows the session title
│   ├── streamHandler.ts      # Streaming text/thinking embeds
│   ├── toolProgress.ts       # Tool execution progress
│   └── usageTracker.ts       # Rate limit & cost tracking
├── tools/
│   └── discordTools.ts       # MCP tools for Discord (file attachments)
├── formatters/
│   ├── embedBuilder.ts       # Discord embeds
│   ├── chunker.ts            # Message chunking
│   └── toolFormatter.ts      # Tool-specific formatting
└── utils/
    ├── filesystem.ts         # Directory listing
    ├── attachments.ts        # Discord attachment processing
    ├── plugins.ts            # Plugin auto-loader
    └── logger.ts             # Logging
```

## License

MIT
