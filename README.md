# t3-grokbot-loop

Generic **T3 Code Durable Workflow** + **Grok Bot Webhook Callback** bridge for continuous, autonomous coding loops across **Windows, macOS, and Linux**.

Unlike CLI-specific Stop hook scripts (which depend on macOS/Linux bash tools and only cover specific CLIs), `t3-grokbot-loop` runs natively inside [T3 Code](https://github.com/pingdotgg/t3code)'s **Durable Workflows** engine (`~/.t3/workflows/`):

- **Project & model agnostic**: Pass `project`, `implementModel`, `reviewModel`, `maxRounds`, `workspaceMode`, and `botName` dynamically on every run.
- **All T3 providers supported**: Works uniformly with Codex, Claude Code, Cursor, Antigravity, Kiro, Grok Build, or any ACP agent configured in T3 Code.
- **Two-tier loop (saves Grok Bot usage)**:
  - **Inner loop (inside T3 Code)**: `implement -> verify -> independent review -> revise` runs durably on your own machine without waking Grok Bot on every small turn.
  - **Outer loop (Grok Bot <-> T3 MCP)**: Wakes Grok Bot via async `fetch()` webhook with exponential-backoff retries **only** when human/bot input is needed (`needs_input`) or when the workflow ends (`onEnd`). Grok Bot can resume a waiting run directly via `t3_workflow(action="signal")`.
- **Zero secrets in Git**: Webhook URLs and Bearer keys are stored in T3 Code's durable key-value store (`T3.store`).
- **Event-loop safe**: Strictly uses non-blocking async `fetch()` so it never stalls the T3 Code server.

## Architecture

```text
Grok Bot
  │  1. t3_workflow(action="start", workflow="grokbot-loop", input={...})
  ▼
T3 Code Durable Workflow (grokbot-loop.ts)
  ├── Round 1..N:
  │     ├─► Implement Agent (worktree, dynamic implementModel)
  │     │     ├─► needs_input ─► POST Grok Bot Webhook ─► wait(decision/rN)
  │     │     │                                                ▲
  │     │     │                    t3_workflow(action="signal")┘
  │     │     └─► done ─► Independent Review Agent (fresh thread, reviewModel)
  │     │                   ├─► approved=false ─► feed review notes to next round
  │     │                   └─► approved=true  ─► complete workflow
  └── onEnd (guaranteed final hook)
        └─► POST final summary (branch, PR, rounds, outcome) to Grok Bot Webhook
```

## Quick Start

### 1. Enable T3 Code Workflows
In T3 Code, enable **Settings → Labs → Workflows** (requires T3 Code v0.1.12+).

### 2. Install the Workflow

**Windows (PowerShell):**
```powershell
git clone https://github.com/weugit/t3-grokbot-loop.git
cd t3-grokbot-loop
.\scripts\install.ps1
```

**macOS / Linux:**
```bash
git clone https://github.com/weugit/t3-grokbot-loop.git
cd t3-grokbot-loop
bash ./scripts/install.sh
```

T3 Code watches `~/.t3/workflows/` and hot-reloads `grokbot-loop.ts` automatically.

### 3. Configure Grok Bot Routine & Store Webhook
1. Create a Webhook-triggered Routine in Grok Bot using [`templates/grokbot-routine-prompt.md`](templates/grokbot-routine-prompt.md).
2. Store the Routine's URL and Authorization header in T3 Code's store (replace `<bot-name>` with a lowercase identifier such as `mainbot`):

```bash
t3 workflow store set grokbot/webhook/<bot-name> '{"url":"https://your-grokbot-webhook-url","authHeader":"Bearer your-routine-key"}'
```

Verify stored webhooks:
```bash
t3 workflow store list grokbot/webhook/
```

### 4. Start a Run
From Grok Bot (via T3 MCP `t3_workflow`) or via CLI:

```bash
t3 workflow start grokbot-loop --key task-001 --input '{
  "project": "D:\\path\\to\\repo",
  "task": "Fix issue #12, add unit tests, and verify build passes.",
  "botName": "mainbot",
  "enableReview": true,
  "maxRounds": 3
}'
```

## Running Tests Locally (Node 22+)

```bash
node --experimental-strip-types tests/workflow.test.mjs
```

## Input Payload Reference

| Field | Type | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `project` | `string` | Yes | — | T3 project ID or absolute repository path |
| `task` | `string` | Yes | — | Task brief and acceptance criteria |
| `botName` | `string` | Yes | — | Target bot key under `grokbot/webhook/<botName>` |
| `taskId` | `string` | No | — | External issue/ticket identifier |
| `title` | `string` | No | Auto | Display title in T3 workflow runs list |
| `implementModel` | `{ instanceId, model, options? }` | No | Project default | Model spec for implementation rounds |
| `reviewModel` | `{ instanceId, model, options? }` | No | Project default | Model spec for independent review threads |
| `enableReview` | `boolean` | No | `true` | Run an independent review thread after each implementation round |
| `maxRounds` | `number` | No | `3` | Maximum auto-revision rounds (clamped to `1..10`) |
| `workspaceMode` | `"worktree" \| "root"` | No | `"worktree"` | Workspace isolation mode for the implementer |
| `baseRef` | `string` | No | — | Base git ref for new worktree (e.g. `"origin/main"`) |
| `startFromOrigin` | `boolean` | No | — | Whether worktree starts from origin |
| `runtimeMode` | `"full-access" \| "auto" \| "auto-accept-edits" \| "approval-required"` | No | `"full-access"` | Permission mode for worker threads |
| `agentTimeout` | `string` | No | `"2 hours"` | Per-attempt timeout for agent turns |
| `decisionTimeout` | `string` | No | `"24 hours"` | Timeout when waiting for Grok Bot `signal` on `needs_input` |
| `environment` | `string` | No | — | Optional linked T3 environment ID |
| `notifyOnRound` | `boolean` | No | `false` | If `true`, also POSTs `round_feedback` on non-final rounds |

## License

MIT
