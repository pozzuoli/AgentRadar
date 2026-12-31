# AgentRadar

Real-time visualization of Claude Code and Codex agent orchestration. Watch your agents think, branch and coordinate as they work.

> **Based on [Agent Flow](https://github.com/patoles/agent-flow) by Simon Patole (Apache-2.0).** AgentRadar is an independent fork. It is not affiliated with or endorsed by the original project or its author. See [NOTICE](NOTICE).

![AgentRadar visualizer](docs/screenshot.png)

## What it does

- **Live node graph** of agents, subagents, tool calls and return flows
- **Claude Code and Codex**: sessions of both runtimes are detected and shown side by side
- **Claude Code hooks**: events reach a local hook server as they happen
- **Codex rollout tailing**: reads `~/.codex/sessions/**/rollout-*.jsonl` (respects `CODEX_HOME`) for tool calls, reasoning and token counts
- **Several sessions at once**, one tab each
- **Interactive canvas**: pan, zoom, click agents and tool calls for details
- **Timeline, transcript and file attention panels**

AgentRadar is installed from source. It is not published to npm or to any extension marketplace.

## Requirements

- [Node.js](https://nodejs.org/) 20.19 or later, or 22.12 or later
- [pnpm](https://pnpm.io/) 10 (`npm install -g pnpm@10`). Use version 10: newer major versions may stop on blocked build scripts
- [Git](https://git-scm.com/)
- Claude Code, Codex, or both

## Install the browser app

The same commands work in PowerShell on Windows and in a shell on macOS or Linux:

```bash
git clone https://github.com/pozzuoli/AgentRadar.git
cd AgentRadar
pnpm install
pnpm run build:app
```

## Use it

Start AgentRadar **from the folder of the project you want to watch**. It shows the sessions that run in that folder or below it.

Windows (PowerShell):

```powershell
cd path\to\your-project
node path\to\AgentRadar\app\dist\app.js
```

macOS and Linux:

```bash
cd path/to/your-project
node path/to/AgentRadar/app/dist/app.js
```

Your browser opens on `http://127.0.0.1:3001`. Start a Claude Code or Codex session in the same folder and its events stream in.

| Option | Description |
|--------|-------------|
| `-p`, `--port <number>` | Server port (default: 3001). If the port is taken, AgentRadar says so and exits |
| `--no-open` | Don't open the browser |
| `-v`, `--verbose` | Show detailed event logs |
| `-h`, `--help` | Show help |

On first start AgentRadar writes its hook script to `~/.claude/agentradar/hook.js` and adds a command hook for it to `~/.claude/settings.json`. Other hooks are left alone. To remove the hook and the folder again, run this from the AgentRadar folder:

```bash
node extension/scripts/uninstall.js
```

## VS Code extension

Build it, open this repository in VS Code and run the **Run Extension** launch configuration (`F5`):

```bash
pnpm run build:all
```

In the window that opens, run **AgentRadar: Open AgentRadar** from the Command Palette, or press `Ctrl+Alt+A` (`Cmd+Alt+A` on macOS).

| Command | Description |
|---------|-------------|
| `AgentRadar: Open AgentRadar` | Open the visualizer panel |
| `AgentRadar: Open AgentRadar to Side` | Open in a side editor column |
| `AgentRadar: Connect to Running Agent` | Manually connect to an agent session |
| `AgentRadar: Configure Claude Code Hooks` | Set up the Claude Code hooks again |

## Settings

VS Code settings:

| Setting | Default | Description |
|---------|---------|-------------|
| `agentVisualizer.runtime` | `"auto"` | Which runtimes to watch: `"auto"` (both), `"claude"` or `"codex"` |
| `agentVisualizer.devServerPort` | `0` | Development server port (0 = production mode) |
| `agentVisualizer.eventLogPath` | `""` | Path to a JSONL event log file to tail and visualize |
| `agentVisualizer.autoOpen` | `false` | Open the visualizer when an agent session starts |

Environment variables for the browser app:

| Variable | Description |
|----------|-------------|
| `AGENTRADAR_RUNTIME` | `claude` or `codex` to watch only that runtime (default: both) |
| `CODEX_HOME` | Location of a non-default Codex install |

## Running beside Agent Flow

AgentRadar keeps its own folder (`~/.claude/agentradar`) and its own hook, and never changes those of Agent Flow. Two limits:

- Both standalone apps default to port 3001, so give one of them another port with `--port`
- The VS Code extensions use the same `agentVisualizer.*` command and setting ids. Enable only one of the two in a VS Code window

## Privacy

AgentRadar sends no telemetry. It reads your local session transcripts and hook events and serves them only on the loopback address (`127.0.0.1`). Other users of the same computer may be able to reach that address. The development scripts turn off Next.js's own telemetry.

## Development

```bash
pnpm install        # dependencies for all packages
pnpm run setup      # configure Claude Code hooks (one-time)
pnpm run dev        # web app on http://localhost:3000 plus the event relay on port 3001
pnpm test           # script, app and web tests
pnpm --dir extension test
```

`pnpm run dev` watches the sessions of the AgentRadar folder itself.

| Script | Description |
|--------|-------------|
| `pnpm run dev:demo` | Start with demo data |
| `pnpm run dev:relay` | Run the event relay on its own |
| `pnpm run dev:extension` | Watch-build the extension |
| `pnpm run build:app` | Build the standalone browser app |
| `pnpm run build:all` | Production build (webview and extension) |
| `pnpm run build:web` | Build the Next.js web app |
| `pnpm run build:extension` | Build the extension |
| `pnpm run build:webview` | Build the webview assets |

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](extension/CHANGELOG.md).

## License

Apache 2.0, see [LICENSE](LICENSE). Original work copyright 2025 Simon Patole, see [NOTICE](NOTICE).
