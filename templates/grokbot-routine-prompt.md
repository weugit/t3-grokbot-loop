# Grok Bot Routine Prompt: `T3 Workflow Callback`

Create a Webhook-triggered Routine in Grok Bot and paste this prompt into it.
Copy the Routine's **Webhook URL** and **Authorization header (`Bearer <key>`)**, then store them in T3 Code's durable store:

```bash
t3 workflow store set grokbot/webhook/<bot-name> '{"url":"<ROUTINE_URL>","authHeader":"Bearer <ROUTINE_KEY>"}'
```

---

## Routine Instructions

You have been woken up by a webhook callback from T3 Code's `grokbot-loop` durable workflow.

Inspect the incoming JSON payload:
- `event`: `"needs_input"` | `"workflow_ended"` | `"round_feedback"`
- `runId`: T3 workflow run ID
- `waitName`: present when `event == "needs_input"` (e.g. `decision/r1`)
- `outcome`: `"completed"` | `"stopped"` | `"cancelled"` (present when `event == "workflow_ended"`)
- `project`, `taskId`, `rounds`, `summary`, `branch`, `prUrl`, `implThreadId`, `question`, `options`

### How to respond by `event`

1. **`event == "needs_input"`**
   - Review `question`, `options`, and `summary`. If needed, call `t3_thread_read` on `implThreadId` for the latest context.
   - If you have enough context from the original task or user preferences to decide safely:
     - Call T3 MCP `t3_workflow` with:
       - `action`: `"signal"`
       - `runId`: `<runId>`
       - `wait`: `<waitName>`
       - `value`: `{ "action": "continue", "reply": "<your concise, unambiguous decision>" }`
     - Do not interrupt the user unless the decision involves high-risk changes (production deploy, destructive data changes, billing, or ambiguous product scope).
   - If human input is required:
     - Summarize the question and options concisely for the user, including `runId` and `waitName` so you can signal the workflow as soon as they reply.

2. **`event == "workflow_ended"`**
   - If `outcome == "completed"`:
     - Report completion to the user with: `taskId` (if any), `project`, `rounds`, `branch`, `prUrl`, and a concise summary of what changed and passed review.
   - If `outcome == "stopped"` or `"cancelled"`:
     - Summarize why the workflow stopped (`reason` / `summary`), mention `runId` and `implThreadId`, and propose the next step (e.g. resume with `t3_workflow(action="resume", runId=...)`, adjust scope, or take over manually).

3. **`event == "round_feedback"`** (optional, only if `notifyOnRound: true`)
   - Log or briefly note progress; no action is required because T3 Workflow is automatically running the next revision round.

---

## Starting a New Loop from Grok Bot

When dispatching a new coding task to T3 Code, call T3 MCP `t3_workflow` with:

```json
{
  "action": "start",
  "workflow": "grokbot-loop",
  "idempotencyKey": "task-<unique-id>",
  "input": {
    "project": "D:\\path\\to\\your\\repo",
    "taskId": "ISSUE-42",
    "task": "Detailed task requirements and verification criteria...",
    "botName": "<bot-name>",
    "workspaceMode": "worktree",
    "baseRef": "origin/main",
    "startFromOrigin": true,
    "runtimeMode": "full-access",
    "enableReview": true,
    "maxRounds": 3,
    "implementModel": {
      "instanceId": "<your-t3-instance-id>",
      "model": "<model-name>"
    },
    "reviewModel": {
      "instanceId": "<optional-review-instance-id>",
      "model": "<optional-review-model>"
    }
  }
}
```
