// T3 Code Durable Workflow: Generic Autonomous Coding Loop + Grok Bot Webhook Callback
// Place in ~/.t3/workflows/grokbot-loop.ts (requires Settings -> Labs -> Workflows enabled)
// Rules:
// - Uses globals injected by T3 Code (T3, Effect, Schema, Option, Duration, Schedule).
// - Erasable TypeScript only (no enum, namespace, or parameter properties).
// - Strictly async I/O (fetch) to avoid blocking the T3 server event loop.

const { workflow, step, agent, wait, title, tags, stop, store } = T3;

const ModelOptionSchema = Schema.Struct({
  id: Schema.String,
  value: Schema.String,
});

const ModelSpecSchema = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(Schema.Array(ModelOptionSchema)),
});

const LoopPayloadSchema = Schema.Struct({
  project: Schema.String,
  task: Schema.String,
  botName: Schema.String,
  taskId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  implementModel: Schema.optional(ModelSpecSchema),
  reviewModel: Schema.optional(ModelSpecSchema),
  enableReview: Schema.optional(Schema.Boolean),
  maxRounds: Schema.optional(Schema.Number),
  workspaceMode: Schema.optional(Schema.Literals(["worktree", "root"])),
  baseRef: Schema.optional(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  runtimeMode: Schema.optional(
    Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
  ),
  agentTimeout: Schema.optional(Schema.String),
  decisionTimeout: Schema.optional(Schema.String),
  environment: Schema.optional(Schema.String),
  notifyOnRound: Schema.optional(Schema.Boolean),
});

const ImplementResultSchema = Schema.Struct({
  status: Schema.Literals(["done", "needs_input", "failed"]),
  summary: Schema.String,
  branch: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.String),
  prUrl: Schema.optional(Schema.String),
  question: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Schema.String)),
});

const ReviewResultSchema = Schema.Struct({
  approved: Schema.Boolean,
  summary: Schema.String,
  feedback: Schema.optional(Schema.String),
});

const DecisionSignalSchema = Schema.Struct({
  action: Schema.Literals(["continue", "stop"]),
  reply: Schema.optional(Schema.String),
});

const WebhookConfigSchema = Schema.Struct({
  url: Schema.String,
  authHeader: Schema.String,
});

const RunSnapshotSchema = Schema.Struct({
  status: Schema.String,
  round: Schema.Number,
  summary: Schema.String,
  branch: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.String),
  prUrl: Schema.optional(Schema.String),
  implThreadId: Schema.optional(Schema.String),
  reviewThreadId: Schema.optional(Schema.String),
});

const LoopReturnSchema = Schema.Struct({
  status: Schema.Literals(["completed", "needs_input", "failed"]),
  rounds: Schema.Number,
  summary: Schema.String,
  branch: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.String),
  prUrl: Schema.optional(Schema.String),
  implThreadId: Schema.optional(Schema.String),
});

function sanitizeBotName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function isAbsoluteWorkspacePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function extractWorktreePath(impl: { worktreePath?: string }, thread: unknown): string | undefined {
  if (typeof impl.worktreePath === "string" && impl.worktreePath.trim().length > 0) {
    return impl.worktreePath.trim();
  }
  if (thread && typeof thread === "object" && "worktreePath" in thread) {
    const value = (thread as { worktreePath?: unknown }).worktreePath;
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

// T3's agent workspaceStrategy (passed as agent() `workspace`) accepts:
//   { type: "root", branch? }
//   { type: "existing_worktree", worktreePath, branch? }
//   { type: "worktree", baseRef, branch?, startFromOrigin?, repositories? }
// Review must attach to the implementer's existing worktree so git diff sees
// committed and uncommitted changes. Do not launch review as type "root"
// (project main checkout) or as a new type "worktree" (a second checkout).
function reviewWorkspace(args: {
  workspaceMode: "worktree" | "root";
  worktreePath: string | undefined;
  branch: string | undefined;
}): Record<string, unknown> {
  const worktreePath = args.worktreePath?.trim();
  if (args.workspaceMode === "worktree" && worktreePath && isAbsoluteWorkspacePath(worktreePath)) {
    return {
      type: "existing_worktree",
      worktreePath,
      ...(args.branch ? { branch: args.branch } : {}),
    };
  }
  return { type: "root" };
}

function webhookEntry(botName: string) {
  return store.entry(`grokbot/webhook/${sanitizeBotName(botName)}`, WebhookConfigSchema);
}

function runSnapshotEntry(runId: string) {
  return store.entry(`grokbot/runs/${runId}`, RunSnapshotSchema);
}

function postWebhookEffect(botName: string, body: Record<string, unknown>) {
  return Effect.gen(function* () {
    const cfgOpt = yield* webhookEntry(botName).get;
    if (Option.isNone(cfgOpt)) {
      return { delivered: false, reason: `webhook not configured for bot "${sanitizeBotName(botName)}"` };
    }
    const cfg = cfgOpt.value;
    const response = yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(cfg.url, {
          method: "POST",
          headers: {
            Authorization: cfg.authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Webhook HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        return res.status;
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return { delivered: true, statusCode: response };
  });
}

const WebhookDeliverySchema = Schema.Struct({
  delivered: Schema.Boolean,
  statusCode: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
});

workflow(
  "grokbot-loop",
  {
    version: 1,
    payload: LoopPayloadSchema,
    returns: LoopReturnSchema,
    onEnd: (payload, end) =>
      Effect.gen(function* () {
        const snapOpt = yield* runSnapshotEntry(end.id).get;
        const snap = Option.isSome(snapOpt) ? snapOpt.value : undefined;
        yield* postWebhookEffect(payload.botName, {
          event: "workflow_ended",
          workflow: "grokbot-loop",
          runId: end.id,
          outcome: end.outcome,
          reason: end.reason ?? null,
          taskId: payload.taskId ?? null,
          project: payload.project,
          botName: payload.botName,
          rounds: snap?.round ?? 0,
          status: snap?.status ?? end.outcome,
          summary: snap?.summary ?? end.reason ?? "Workflow ended.",
          branch: snap?.branch ?? null,
          prUrl: snap?.prUrl ?? null,
          implThreadId: snap?.implThreadId ?? null,
          reviewThreadId: snap?.reviewThreadId ?? null,
        });
        yield* runSnapshotEntry(end.id).delete;
      }),
  },
  Effect.fn(function* (payload, run) {
    const maxRounds = Math.min(Math.max(Math.floor(payload.maxRounds ?? 3), 1), 10);
    const enableReview = payload.enableReview ?? true;
    const workspaceMode = payload.workspaceMode ?? "worktree";
    const runtimeMode = payload.runtimeMode ?? "full-access";
    const agentTimeout = payload.agentTimeout ?? "2 hours";
    const decisionTimeout = payload.decisionTimeout ?? "24 hours";
    const notifyOnRound = payload.notifyOnRound ?? false;

    const displayTitle = payload.title
      ? payload.title
      : payload.taskId
        ? `[${payload.taskId}] ${payload.task.slice(0, 120)}`
        : payload.task.slice(0, 140);

    yield* title(displayTitle);
    yield* tags(["grokbot-loop", `bot:${sanitizeBotName(payload.botName)}`]);

    let implThread: unknown = undefined;
    let implThreadId: string | undefined = undefined;
    let lastBranch: string | undefined = undefined;
    let lastWorktreePath: string | undefined = undefined;
    let lastPrUrl: string | undefined = undefined;
    let lastSummary = "";
    let nextInstruction = [
      payload.task,
      "",
      "Execution rules:",
      "- Inspect the repository first, implement the requested change, and run relevant build/test/lint checks.",
      "- Do NOT delete the worktree or force-push.",
      "- Return structured output with status='done' only when changes are verified; use status='needs_input' with a clear question and options if a decision is required; use status='failed' if blocked.",
      ...(workspaceMode === "worktree"
        ? [
            "- Always include worktreePath set to the absolute path of the workspace you edited (your current working directory) and branch set to the current git branch. The independent reviewer is launched into this exact worktree, including uncommitted changes.",
          ]
        : []),
    ].join("\n");

    for (let round = 1; round <= maxRounds; round++) {
      const implStepName = `implement/r${round}`;
      const implOptions: Record<string, unknown> =
        implThread === undefined
          ? {
              project: payload.project,
              brief: nextInstruction,
              returns: ImplementResultSchema,
              runtimeMode,
              timeout: agentTimeout,
              title: `${displayTitle} (impl)`,
              workspace:
                workspaceMode === "worktree"
                  ? {
                      type: "worktree",
                      ...(payload.baseRef ? { baseRef: payload.baseRef } : {}),
                      ...(payload.startFromOrigin !== undefined
                        ? { startFromOrigin: payload.startFromOrigin }
                        : {}),
                    }
                  : { type: "root" },
              ...(payload.implementModel ? { model: payload.implementModel } : {}),
              ...(payload.environment ? { environment: payload.environment } : {}),
            }
          : {
              thread: implThread,
              brief: nextInstruction,
              returns: ImplementResultSchema,
              timeout: agentTimeout,
            };

      const implRun = yield* agent.try(implStepName, implOptions);

      if (implRun.outcome === "failed") {
        lastSummary = `Implementation failed in round ${round}: ${implRun.reason}`;
        yield* step(
          `save-state/impl-fail-r${round}`,
          { returns: Schema.Void },
          runSnapshotEntry(run.id).set({
            status: "failed",
            round,
            summary: lastSummary,
            branch: lastBranch,
            prUrl: lastPrUrl,
            implThreadId,
          }),
        );
        return yield* stop(lastSummary);
      }

      implThread = implRun.thread;
      if (typeof implRun.thread === "string") {
        implThreadId = implRun.thread;
      } else if (implRun.thread && typeof implRun.thread === "object" && "id" in implRun.thread) {
        implThreadId = String((implRun.thread as { id: unknown }).id);
      }

      const impl = implRun.value;
      lastSummary = impl.summary;
      if (impl.branch) lastBranch = impl.branch;
      const reportedWorktreePath = extractWorktreePath(impl, implRun.thread);
      if (reportedWorktreePath) lastWorktreePath = reportedWorktreePath;
      if (impl.prUrl) lastPrUrl = impl.prUrl;

      yield* step(
        `save-state/impl-r${round}`,
        { returns: Schema.Void },
        runSnapshotEntry(run.id).set({
          status: impl.status,
          round,
          summary: lastSummary,
          branch: lastBranch,
          worktreePath: lastWorktreePath,
          prUrl: lastPrUrl,
          implThreadId,
        }),
      );

      if (impl.status === "failed") {
        return yield* stop(`Agent reported failure in round ${round}: ${impl.summary}`);
      }

      if (impl.status === "needs_input") {
        const waitName = `decision/r${round}`;
        yield* step.try(
          `notify-input/r${round}`,
          {
            returns: WebhookDeliverySchema,
            retry: { times: 3, schedule: Schedule.exponential("2 seconds") },
          },
          postWebhookEffect(payload.botName, {
            event: "needs_input",
            workflow: "grokbot-loop",
            runId: run.id,
            waitName,
            round,
            taskId: payload.taskId ?? null,
            project: payload.project,
            botName: payload.botName,
            summary: impl.summary,
            question: impl.question ?? impl.summary,
            options: impl.options ?? [],
            branch: lastBranch ?? null,
            implThreadId: implThreadId ?? null,
          }),
        );

        const decision = yield* wait(waitName, {
          returns: DecisionSignalSchema,
          timeout: decisionTimeout,
        });

        if (Option.isNone(decision)) {
          return yield* stop(`Timed out waiting for decision on ${waitName}`);
        }
        if (decision.value.action === "stop") {
          return yield* stop(decision.value.reply ?? "Stopped by external decision");
        }

        nextInstruction = [
          "Decision received from orchestrator:",
          decision.value.reply ?? "Proceed with your recommended option.",
          "",
          "Continue implementing, verify with tests, and return the structured status.",
        ].join("\n");
        continue;
      }

      if (!enableReview) {
        return {
          status: "completed",
          rounds: round,
          summary: lastSummary,
          branch: lastBranch,
          worktreePath: lastWorktreePath,
          prUrl: lastPrUrl,
          implThreadId,
        };
      }

      const reviewWorkspaceConfig = reviewWorkspace({
        workspaceMode,
        worktreePath: lastWorktreePath,
        branch: lastBranch,
      });
      const reviewInImplementerWorktree = reviewWorkspaceConfig.type === "existing_worktree";

      const reviewBrief = [
        "You are an independent code reviewer inspecting the latest changes for this task.",
        "",
        `Original task:\n${payload.task}`,
        "",
        `Implementer summary (round ${round}):\n${impl.summary}`,
        lastBranch ? `Branch: ${lastBranch}` : "",
        lastWorktreePath ? `Worktree path: ${lastWorktreePath}` : "",
        lastPrUrl ? `PR: ${lastPrUrl}` : "",
        "",
        "Review instructions:",
        reviewInImplementerWorktree
          ? "- You are already launched inside the implementer's existing worktree (including uncommitted changes). Stay in this directory. Inspect git status and git diff, and run build/tests here. Do not run git worktree list or hunt for another checkout."
          : "- Inspect the git diff and run build/tests if needed (do not make unrelated edits).",
        "- Set approved=true only if the implementation satisfies the task cleanly with passing verification.",
        "- If approved=false, provide concrete, actionable feedback so the implementer can fix every issue in the next round.",
      ]
        .filter(Boolean)
        .join("\n");

      const reviewRun = yield* agent.try(`review/r${round}`, {
        project: payload.project,
        brief: reviewBrief,
        returns: ReviewResultSchema,
        runtimeMode,
        timeout: agentTimeout,
        title: `${displayTitle} (review r${round})`,
        workspace: reviewWorkspaceConfig,
        ...(payload.reviewModel ? { model: payload.reviewModel } : {}),
        ...(payload.environment ? { environment: payload.environment } : {}),
      });

      if (reviewRun.outcome === "failed") {
        return yield* stop(`Review failed in round ${round}: ${reviewRun.reason}`);
      }

      const review = reviewRun.value;
      const reviewThreadId =
        typeof reviewRun.thread === "string"
          ? reviewRun.thread
          : reviewRun.thread && typeof reviewRun.thread === "object" && "id" in reviewRun.thread
            ? String((reviewRun.thread as { id: unknown }).id)
            : undefined;

      yield* step(
        `save-state/review-r${round}`,
        { returns: Schema.Void },
        runSnapshotEntry(run.id).set({
          status: review.approved ? "completed" : "revising",
          round,
          summary: review.approved ? `${lastSummary}\n\nReview: ${review.summary}` : review.summary,
          branch: lastBranch,
          worktreePath: lastWorktreePath,
          prUrl: lastPrUrl,
          implThreadId,
          reviewThreadId,
        }),
      );

      if (review.approved) {
        return {
          status: "completed",
          rounds: round,
          summary: `${lastSummary}\n\nReview approved: ${review.summary}`,
          branch: lastBranch,
          worktreePath: lastWorktreePath,
          prUrl: lastPrUrl,
          implThreadId,
        };
      }

      if (notifyOnRound) {
        yield* step.try(
          `notify-round/r${round}`,
          {
            returns: WebhookDeliverySchema,
            retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
          },
          postWebhookEffect(payload.botName, {
            event: "round_feedback",
            workflow: "grokbot-loop",
            runId: run.id,
            round,
            maxRounds,
            taskId: payload.taskId ?? null,
            project: payload.project,
            summary: review.summary,
            feedback: review.feedback ?? review.summary,
          }),
        );
      }

      nextInstruction = [
        `Independent review (round ${round}) requested changes:`,
        review.feedback ?? review.summary,
        "",
        "Address all review items, re-run verification checks, and return updated structured output.",
      ].join("\n");
    }

    return yield* stop(`Reached maxRounds (${maxRounds}) without review approval. Last summary: ${lastSummary}`);
  }),
);
