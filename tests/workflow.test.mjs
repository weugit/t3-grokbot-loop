import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const receivedWebhooks = [];
let failNextCount = 0;

globalThis.fetch = async (url, init) => {
  if (failNextCount > 0) {
    failNextCount--;
    return { ok: false, status: 500, text: async () => "simulated transient error" };
  }
  receivedWebhooks.push({
    url,
    method: init.method,
    auth: init.headers.Authorization,
    payload: JSON.parse(init.body),
    hasSignal: Boolean(init.signal),
  });
  return { ok: true, status: 200, text: async () => '{"ok":true}' };
};

class StopSignal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function mkEffect(run) {
  return {
    _run: run,
    *[Symbol.iterator]() {
      return yield this;
    },
  };
}

async function runEff(eff) {
  return eff && typeof eff._run === "function" ? await eff._run() : await eff;
}

const Option = {
  some: (value) => ({ _tag: "Some", value }),
  none: () => ({ _tag: "None" }),
  isNone: (opt) => opt._tag === "None",
  isSome: (opt) => opt._tag === "Some",
};

const Schema = {
  String: { _t: "string" },
  Number: { _t: "number" },
  Boolean: { _t: "boolean" },
  Void: { _t: "void" },
  Struct: (fields) => ({ _t: "struct", fields }),
  Array: (item) => ({ _t: "array", item }),
  optional: (inner) => ({ _t: "optional", inner }),
  Literals: (vals) => ({ _t: "literals", vals }),
};

const Schedule = { exponential: (d) => ({ _t: "exponential", d }) };
const Duration = {};

const Effect = {
  fn: (genFn) => (...args) =>
    mkEffect(async () => {
      const it = genFn(...args);
      let next = it.next();
      while (!next.done) {
        const val = await runEff(next.value);
        next = it.next(val);
      }
      return next.value;
    }),
  gen: (genFn) =>
    mkEffect(async () => {
      const it = genFn();
      let next = it.next();
      while (!next.done) {
        const val = await runEff(next.value);
        next = it.next(val);
      }
      return next.value;
    }),
  tryPromise: ({ try: tryFn, catch: catchFn }) =>
    mkEffect(async () => {
      try {
        return await tryFn();
      } catch (e) {
        throw catchFn(e);
      }
    }),
};

const kvStore = new Map();
let registeredWorkflow = null;
let currentScenario = null;
let usedStepNames = new Set();

const store = {
  entry: (key) => ({
    get: mkEffect(async () => (kvStore.has(key) ? Option.some(kvStore.get(key)) : Option.none())),
    set: (val) =>
      mkEffect(async () => {
        kvStore.set(key, val);
      }),
    delete: mkEffect(async () => {
      kvStore.delete(key);
    }),
  }),
};

function assertUniqueName(name) {
  assert.ok(!usedStepNames.has(name), `Duplicate step name: ${name}`);
  usedStepNames.add(name);
}

const step = (name, opts, eff) =>
  mkEffect(async () => {
    assertUniqueName(name);
    const maxAttempts = (opts?.retry?.times ?? 0) + 1;
    let lastErr;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        return await runEff(eff);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  });

step.try = (name, opts, eff) =>
  mkEffect(async () => {
    try {
      return { outcome: "done", value: await runEff(step(name, opts, eff)) };
    } catch (e) {
      return { outcome: "failed", reason: e.message };
    }
  });

const agent = (name, opts) =>
  mkEffect(async () => {
    assertUniqueName(name);
    if (opts.thread !== undefined) {
      for (const forbidden of ["project", "workspace", "model", "runtimeMode", "environment", "title"]) {
        assert.equal(
          opts[forbidden],
          undefined,
          `Forbidden option "${forbidden}" passed on thread continuation in ${name}`,
        );
      }
    }
    return currentScenario.onAgent(name, opts);
  });

agent.try = (name, opts) =>
  mkEffect(async () => {
    try {
      return { outcome: "done", ...(await runEff(agent(name, opts))) };
    } catch (e) {
      return { outcome: "failed", reason: e.message };
    }
  });

globalThis.T3 = {
  workflow: (name, options, body) => {
    registeredWorkflow = { name, options, body };
    return registeredWorkflow;
  },
  step,
  agent,
  wait: (name, opts) =>
    mkEffect(async () => {
      assertUniqueName(name);
      return currentScenario.onWait(name, opts);
    }),
  title: () => mkEffect(async () => {}),
  tags: () => mkEffect(async () => {}),
  stop: (reason) =>
    mkEffect(async () => {
      throw new StopSignal(reason);
    }),
  store,
};
globalThis.Effect = Effect;
globalThis.Schema = Schema;
globalThis.Option = Option;
globalThis.Duration = Duration;
globalThis.Schedule = Schedule;

const workflowUrl = pathToFileURL(path.resolve("workflows/grokbot-loop.ts")).href;
await import(workflowUrl);
assert.equal(registeredWorkflow?.name, "grokbot-loop");
console.log("PASS: workflows/grokbot-loop.ts loaded cleanly");

async function runWorkflow(runId, payload, scenario) {
  usedStepNames = new Set();
  currentScenario = scenario;
  let outcome = "completed";
  let reason;
  let result;
  try {
    result = await runEff(registeredWorkflow.body(payload, { id: runId }));
  } catch (e) {
    if (e instanceof StopSignal) {
      outcome = "stopped";
      reason = e.reason;
    } else {
      throw e;
    }
  }
  await runEff(registeredWorkflow.options.onEnd(payload, { id: runId, outcome, reason }));
  return { outcome, reason, result };
}

kvStore.set("grokbot/webhook/mainbot", {
  url: "https://example.invalid/grokbot/routine",
  authHeader: "Bearer test-secret-key",
});

// Scenario 1: Round 1 review reject -> Round 2 revise -> Review approve -> onEnd webhook + cleanup
receivedWebhooks.length = 0;
const s1 = await runWorkflow(
  "run-001",
  {
    project: "D:\\Codex\\Open\\demo",
    task: "Add feature X",
    taskId: "TASK-1",
    botName: "mainbot",
    maxRounds: 3,
    implementModel: { instanceId: "wesoft", model: "codex-5" },
    reviewModel: { instanceId: "suohai", model: "cursor-sonnet" },
  },
  {
    onAgent: (name, opts) => {
      if (name === "implement/r1") {
        assert.equal(opts.workspace.type, "worktree");
        return { thread: "thr-impl-1", value: { status: "done", summary: "Initial impl", branch: "feat/x" } };
      }
      if (name === "review/r1") {
        return {
          thread: "thr-rev-1",
          value: { approved: false, summary: "Missing edge test", feedback: "Add null check test" },
        };
      }
      if (name === "implement/r2") {
        assert.equal(opts.thread, "thr-impl-1");
        assert.ok(opts.brief.includes("Add null check test"));
        return {
          thread: "thr-impl-1",
          value: {
            status: "done",
            summary: "Added null check test",
            branch: "feat/x",
            prUrl: "https://github.com/weugit/demo/pull/1",
          },
        };
      }
      if (name === "review/r2") {
        return { thread: "thr-rev-2", value: { approved: true, summary: "LGTM, tests pass" } };
      }
      throw new Error(`Unexpected agent call: ${name}`);
    },
  },
);
assert.equal(s1.outcome, "completed");
assert.equal(s1.result.rounds, 2);
assert.equal(receivedWebhooks.length, 1);
assert.equal(receivedWebhooks[0].auth, "Bearer test-secret-key");
assert.equal(receivedWebhooks[0].payload.event, "workflow_ended");
assert.equal(receivedWebhooks[0].payload.prUrl, "https://github.com/weugit/demo/pull/1");
assert.equal(kvStore.has("grokbot/runs/run-001"), false);
console.log("PASS: Scenario 1 (multi-round impl -> review reject -> revise -> approve -> onEnd + cleanup)");

// Scenario 2: needs_input -> HTTP 500 retry -> signal resume -> complete
receivedWebhooks.length = 0;
failNextCount = 1;
const s2 = await runWorkflow(
  "run-002",
  {
    project: "D:\\Codex\\Open\\demo",
    task: "Refactor auth",
    botName: "mainbot",
    enableReview: false,
    maxRounds: 3,
  },
  {
    onAgent: (name, opts) => {
      if (name === "implement/r1") {
        return {
          thread: "thr-impl-2",
          value: {
            status: "needs_input",
            summary: "Need DB choice",
            question: "SQLite or Postgres?",
            options: ["SQLite", "Postgres"],
          },
        };
      }
      if (name === "implement/r2") {
        assert.ok(opts.brief.includes("Use SQLite"));
        return {
          thread: "thr-impl-2",
          value: { status: "done", summary: "Implemented with SQLite", branch: "feat/sqlite" },
        };
      }
      throw new Error(`Unexpected agent call: ${name}`);
    },
    onWait: (name) => {
      assert.equal(name, "decision/r1");
      return Option.some({ action: "continue", reply: "Use SQLite" });
    },
  },
);
assert.equal(s2.outcome, "completed");
assert.equal(receivedWebhooks.length, 2);
assert.equal(receivedWebhooks[0].payload.event, "needs_input");
assert.equal(receivedWebhooks[0].payload.waitName, "decision/r1");
assert.equal(receivedWebhooks[1].payload.event, "workflow_ended");
console.log("PASS: Scenario 2 (needs_input -> HTTP 500 retry -> signal resume -> complete)");

// Scenario 3: maxRounds guardrail
receivedWebhooks.length = 0;
const s3 = await runWorkflow(
  "run-003",
  { project: "D:\\Codex\\Open\\demo", task: "Hard bug", botName: "mainbot", maxRounds: 2 },
  {
    onAgent: (name) => {
      if (name.startsWith("implement/")) return { thread: "thr-3", value: { status: "done", summary: "Attempt" } };
      if (name.startsWith("review/")) {
        return { thread: "thr-r", value: { approved: false, summary: "Still failing", feedback: "Fix test" } };
      }
      throw new Error(`Unexpected: ${name}`);
    },
  },
);
assert.equal(s3.outcome, "stopped");
assert.ok(s3.reason.includes("Reached maxRounds (2)"));
assert.equal(receivedWebhooks.length, 1);
assert.equal(receivedWebhooks[0].payload.outcome, "stopped");
console.log("PASS: Scenario 3 (maxRounds=2 guardrail stops cleanly and notifies via onEnd)");

console.log("ALL TESTS PASSED!");
