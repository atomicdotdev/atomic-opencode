import { appendFileSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/** Atomic lifecycle and provenance hooks, isolated and ordered per session. */

const ATOMIC_AGENT_VERSION = "1.3.0";

// OpenCode event/message times are epoch milliseconds. Hooks without a source
// time use callback receipt time, captured before any queue or async lookup.
function eventTimestamp(value?) {
  const date = new Date(
    typeof value === "number" || typeof value === "string" ? value : Date.now(),
  );
  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : new Date(Date.now()).toISOString();
}

/**
 * Whether `directory` is an Atomic repository root, mirroring the CLI's
 * `find_repository_root_from`: a bare `.atomic/` directory (e.g. `~/.atomic`
 * holding only global configuration) is not a repository, so the graph
 * database — or a linked-worktree/sandbox pointer — must be present.
 * Filesystem-only, so it can be re-checked before every dispatch.
 */
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function repositoryAt(directory) {
  const dot = `${directory}/.atomic`;
  if (isDirectory(dot)) {
    // Linked worktrees keep a pointer to the common Atomic directory.
    if (isFile(`${dot}/repository`)) return true;
    // Canonical repository database (current and legacy layouts).
    if (isFile(`${dot}/atomic.redb`)) return true;
    if (isFile(`${dot}/pristine.redb`)) return true;
  }
  // A sandbox working tree points at the canonical repository.
  return isFile(`${directory}/.atomic-sandbox`);
}

/** Memoized `atomic --version` probe; only reached once a repository exists. */
let cliAvailableResult;
function cliAvailable() {
  if (cliAvailableResult === undefined) {
    try {
      cliAvailableResult =
        Bun.spawnSync(["atomic", "--version"], {
          stdout: "pipe",
          stderr: "pipe",
        }).exitCode === 0;
    } catch {
      cliAvailableResult = false;
    }
  }
  return cliAvailableResult;
}

function atomicEnabled(directory) {
  // Probe the filesystem first: no repository means no CLI spawn at all.
  return repositoryAt(directory) && cliAvailable();
}

/**
 * Per-directory turn tracker shared by the OpenCode v1 and v2 plugin APIs.
 * `invoke` runs one foreground `atomic agent hooks` command and resolves its
 * exit status; the two hosts only differ in how they spawn that command.
 * `enabled` is re-evaluated before every dispatch so a repository that is
 * created or removed after setup is honored without a plugin reload.
 * `authorize`, when present, is consulted immediately before every CLI
 * invocation (inside the session's serialized queue) with a fresh answer;
 * a session that no longer belongs to this directory never records here.
 */
const createTracker = (directory, invoke, enabled, authorize) => {
  const sessions = new Map();
  function stateFor(sid) {
    if (!sessions.has(sid))
      sessions.set(sid, {
        tail: Promise.resolve(),
        started: false,
        closed: false,
        active: false,
        model: null,
        provider: null,
        turns: 0,
        turnStartTime: null,
        stopTimestamp: null,
        tools: new Map(),
        reasoning: new Map(),
        text: new Map(),
        assistants: new Set(),
        steps: new Set(),
        completedSteps: new Set(),
        finishes: new Map(),
        // The user message the active turn answers, the user message each
        // assistant message answers, and prompts that arrived mid-turn.
        turnUser: null,
        parents: new Map(),
        pending: [],
      });
    return sessions.get(sid);
  }
  function logFailure(sid, verb, message) {
    try {
      appendFileSync(
        `${directory}/.atomic/hook-errors.log`,
        `${new Date().toISOString()} ${sid} ${verb} ${message}\n`,
      );
    } catch {}
  }
  async function hook(sid, verb, payload = {}, timestamp = eventTimestamp()) {
    // Re-validate before every dispatch: the repository may have appeared or
    // disappeared since this instance loaded. When it is gone, skip the
    // dispatch entirely instead of surfacing a CLI failure on every tool call.
    // Returns false when skipped so callers can keep their pending state.
    if (enabled && !enabled()) return false;
    // Ownership is authoritative only at invocation time: this runs inside
    // the session's serialized queue, so a callback that was queued while the
    // session still lived here is re-checked after any wait, immediately
    // before the CLI runs. Unresolvable sessions fail closed (skip).
    // `session-end` is exempt: the session is already gone from the host by
    // then, so its location cannot be resolved — finalizing a session this
    // repo actually recorded (state.started) is the designed behavior.
    if (authorize && verb !== "session-end") {
      if (!(await authorize(sid))) return false;
      if (enabled && !enabled()) return false;
    }
    const json = JSON.stringify({
      ...payload,
      session_id: sid,
      cwd: directory,
      timestamp,
    });
    // Wait for the operation itself, not merely its background launcher.
    const result = await invoke(json, verb);
    if (result.exitCode !== 0)
      throw new Error(
        `exit ${result.exitCode}: ${String(result.stderr).trim()}`,
      );
    return true;
  }
  // Events can arrive while an earlier callback awaits I/O. Only callbacks
  // belonging to the same session wait on one another.
  function enqueue(sid, operation, callback, strict = false, timestamp?) {
    if (typeof sid !== "string" || !sid) return Promise.resolve();
    const capturedTimestamp = eventTimestamp(timestamp);
    const state = stateFor(sid);
    const next = state.tail.then(async () => {
      if (!state.closed) await callback(state, capturedTimestamp);
    });
    state.tail = next.catch((error) =>
      logFailure(sid, operation, String(error)),
    );
    return strict ? next : state.tail;
  }
  async function start(sid, state, timestamp) {
    if (!state.started) {
      // Only a dispatched session-start marks the session started: when the
      // repository is absent the dispatch is skipped, so a repository that
      // appears later still receives its startup dispatch.
      state.started = await hook(
        sid,
        "session-start",
        { source: "startup" },
        timestamp,
      );
    }
  }
  async function beginTurn(sid, state, timestamp, payload?) {
    await start(sid, state, timestamp);
    if (!state.started || state.active) return;
    // Programmatic/subagent and resumed turns need not emit chat.message.
    // A tool or model step must activate the CLI turn before it can end.
    // Do not claim activation until the foreground hook has succeeded.
    // A turn activated by a step or tool takes the oldest prompt that is
    // still waiting for its answer, retaining its original timestamp.
    const pending = payload == null ? state.pending[0] : undefined;
    const promptTimestamp = pending?.timestamp ?? timestamp;
    const dispatched = await hook(
      sid,
      "user-prompt",
      {
        model: state.model,
        provider: state.provider,
        ...(payload ?? pending?.payload),
      },
      promptTimestamp,
    );
    if (!dispatched) return;
    if (pending) state.pending.shift();
    state.active = true;
    state.turnStartTime = Date.parse(promptTimestamp);
  }
  // A prompt is a turn of its own. OpenCode keeps running the current turn
  // after a new prompt arrives, and only emits session.idle once every
  // queued prompt is answered, so a prompt that lands mid-turn waits until
  // the model starts answering it instead of being folded into the running
  // turn (whose tokens and cost it would otherwise absorb).
  function queuePrompt(sid, state, payload, timestamp) {
    if (state.active && state.turnUser != null) {
      state.pending.push({ payload, timestamp });
      return Promise.resolve();
    }
    return beginTurn(sid, state, timestamp, payload);
  }
  // A model step belongs to the user message its assistant message answers.
  // The first step answering a different user message closes the running
  // turn and opens the next one.
  async function beginStep(sid, state, stepID, messageID, timestamp) {
    const parent =
      messageID != null ? state.parents.get(messageID) : undefined;
    const answersAnotherPrompt =
      state.active &&
      parent != null &&
      state.turnUser != null &&
      parent !== state.turnUser;
    if (answersAnotherPrompt) {
      await stopTurn(sid, state, timestamp);
      if (state.active) return;
    }
    await beginTurn(sid, state, timestamp);
    if (!state.active) return;
    if (parent != null && state.turnUser == null) state.turnUser = parent;
    state.steps.add(stepID);
  }
  function reset(state) {
    state.reasoning.clear();
    state.text.clear();
    state.assistants.clear();
    state.steps.clear();
    state.finishes.clear();
    state.tools.clear();
    state.turnStartTime = null;
    state.turnUser = null;
    state.stopTimestamp = null;
  }
  async function stopTurn(sid, state, timestamp) {
    if (!state.active) return;
    await start(sid, state, timestamp);
    // A failed Stop retries the same turn boundary, not a later timestamp.
    state.stopTimestamp ??= timestamp;
    const reasoning_blocks = [...state.reasoning.values()]
      .map((b) => ({
        text: (b.text || "").trim(),
        duration_ms:
          b.start != null && b.end != null
            ? Math.max(0, b.end - b.start)
            : undefined,
      }))
      .filter((b) => b.text.length > 0);
    const response = [...state.text.values()]
      .map((t) => t.trim())
      .filter(Boolean)
      .pop();
    const totals = {
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0,
      finish_reason: undefined,
    };
    for (const part of state.finishes.values()) {
      const t = part.tokens ?? {};
      totals.input_tokens += t.input ?? 0;
      totals.output_tokens += t.output ?? 0;
      totals.reasoning_tokens += t.reasoning ?? 0;
      totals.cache_read_tokens += t.cache?.read ?? 0;
      totals.cache_write_tokens += t.cache?.write ?? 0;
      totals.cost_usd += part.cost ?? 0;
      if (part.reason) totals.finish_reason = part.reason;
    }
    const turn = state.turns + 1;
    const dispatched = await hook(sid, "stop", {
      turn_number: turn,
      model: state.model,
      provider: state.provider,
      turn_duration_ms:
        state.turnStartTime != null
          ? Math.max(0, Date.parse(state.stopTimestamp) - state.turnStartTime)
          : undefined,
      reasoning_blocks: reasoning_blocks.length
        ? reasoning_blocks
        : undefined,
      response,
      ...(state.steps.size
        ? {
            ...totals,
            cost_usd: totals.cost_usd || undefined,
            step_count: state.steps.size,
          }
        : {}),
    }, state.stopTimestamp);
    // A skipped dispatch (no repository) retains the finished turn exactly
    // like a failed one, so a later attempt records it once the repository
    // exists again.
    if (!dispatched) return;
    state.turns = turn;
    state.active = false;
    state.completedSteps = new Set(state.steps);
    for (const [assistantID, userID] of state.parents)
      if (userID === state.turnUser) state.parents.delete(assistantID);
    reset(state);
  }
  async function endSession(sid, timestamp) {
    const state = stateFor(sid);
    if (state.started)
      await hook(sid, "session-end", { reason: "deleted" }, timestamp);
    state.closed = true;
    reset(state);
    sessions.delete(sid);
  }
  // Read-only lookup: never materialize state just to ask. A session the
  // plugin has started has a session ledger on disk, which is the CLI's
  // precondition for accepting a turn-bound work-start declaration.
  function isStarted(sid) {
    const state = sessions.get(sid);
    return !!(state && state.started);
  }
  return {
    stateFor,
    hook,
    enqueue,
    start,
    beginTurn,
    beginStep,
    queuePrompt,
    stopTurn,
    endSession,
    isStarted,
  };
};

/** OpenCode v1 plugin: hooks returned by value, invoked with a Bun `$` shell. */
export const AtomicHooksPlugin = async ({ directory, $ }) => {
  if (typeof directory !== "string") return {};
  // Hooks are always registered; each dispatch re-checks repository presence
  // so a repository created after load is picked up without a restart, and a
  // missing repository makes every hook a no-op (no CLI spawn, no failures).
  const enabled = () => atomicEnabled(directory);
  const t = createTracker(
    directory,
    async (json, verb) =>
      $`echo ${json} | atomic agent hooks opencode ${verb} --foreground`.nothrow(),
    enabled,
  );
  const { enqueue, start, beginTurn, beginStep, queuePrompt, stopTurn } = t;
  return {
    event: async ({ event }) => {
      const props = event.properties ?? {};
      if (event.type === "session.created") {
        const sid = props.sessionID ?? props.info?.id;
        return enqueue(
          sid,
          event.type,
          (state, timestamp) => start(sid, state, timestamp),
          false,
          props.info?.time?.created,
        );
      }
      if (event.type === "message.updated") {
        const info = props.info;
        return enqueue(info?.sessionID, event.type, (state) => {
          if (info.role === "assistant" && info.id) {
            state.assistants.add(info.id);
            if (info.parentID) state.parents.set(info.id, info.parentID);
            if (info.modelID) state.model = info.modelID;
            if (info.providerID) state.provider = info.providerID;
          }
        });
      }
      if (event.type === "message.part.updated") {
        const part = props.part;
        return enqueue(part?.sessionID, event.type, async (state, timestamp) => {
          if (part.type === "reasoning") {
            state.reasoning.set(part.id, {
              text: part.text ?? "",
              start: part.time?.start,
              end: part.time?.end,
            });
          } else if (part.type === "text") {
            if (state.assistants.has(part.messageID))
              state.text.set(part.id, part.text ?? "");
          } else if (part.type === "step-start") {
            // OpenCode can resend the last step snapshot after idle.
            if (state.completedSteps.has(part.id)) return;
            await beginStep(
              part.sessionID,
              state,
              part.id,
              part.messageID,
              timestamp,
            );
          } else if (part.type === "step-finish") {
            // Updates are snapshots, not incremental token deltas.
            state.finishes.set(part.id, part);
          }
        });
      }
      if (event.type === "message.part.removed") {
        return enqueue(props.sessionID, event.type, (state) => {
          state.reasoning.delete(props.partID);
          state.text.delete(props.partID);
          state.steps.delete(props.partID);
          state.finishes.delete(props.partID);
        });
      }
      if (event.type === "session.idle") {
        const sid = props.sessionID;
        return enqueue(sid, event.type, (state, timestamp) =>
          stopTurn(sid, state, timestamp),
        );
      }
      if (event.type === "session.deleted") {
        const sid = props.sessionID ?? props.info?.id;
        return enqueue(sid, event.type, (_state, timestamp) =>
          t.endSession(sid, timestamp),
        );
      }
    },
    "chat.message": async (input, output) => {
      const sid = input.sessionID;
      return enqueue(sid, "chat.message", async (state, timestamp) => {
        if (input.model) {
          state.model = input.model.modelID;
          state.provider = input.model.providerID;
        }
        const prompt = output.parts
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n")
          .trim();
        await queuePrompt(sid, state, {
          prompt: prompt || undefined,
          model: state.model,
          provider: state.provider,
        }, timestamp);
      }, false, output.message?.time?.created);
    },
    "tool.execute.before": async (input, output) => {
      const sid = input.sessionID;
      return enqueue(
        sid,
        "before-tool",
        async (state, timestamp) => {
          await beginTurn(sid, state, timestamp);
          if (!state.active) return;
          const args = output.args || {};
          const dispatched = await t.hook(sid, "before-tool", {
            tool_name: input.tool,
            tool_call_id: input.callID,
            tool_input: args,
          }, timestamp);
          if (dispatched)
            state.tools.set(input.callID, { start: Date.parse(timestamp), args });
        },
        true,
      );
    },
    "tool.execute.after": async (input, output) => {
      const sid = input.sessionID;
      return enqueue(sid, "after-tool", async (state, timestamp) => {
        await beginTurn(sid, state, timestamp);
        if (!state.active) return;
        const saved = state.tools.get(input.callID),
          args = saved?.args || {};
        const raw = output.output;
        const toolOutput =
          typeof raw === "string"
            ? raw.length > 2048
              ? raw.slice(0, 2048) + "…"
              : raw
            : undefined;
        const exit = output.metadata?.exit;
        await t.hook(sid, "after-tool", {
          tool_name: input.tool,
          tool_call_id: input.callID,
          tool_input: args,
          tool_output: toolOutput,
          title: output.title,
          file_path: args.filePath || args.path,
          exit_code: typeof exit === "number" ? exit : undefined,
          status: "completed",
          duration: saved
            ? Math.max(0, Date.parse(timestamp) - saved.start)
            : undefined,
        }, timestamp);
        state.tools.delete(input.callID);
      });
    },
    "shell.env": async (input, output) => {
      if (!enabled()) return;
      output.env.ATOMIC_AGENT = "opencode";
      output.env.ATOMIC_AGENT_VERSION = ATOMIC_AGENT_VERSION;
      // Supply session context so a work-start declaration
      // (`atomic intent update <id> --status in_progress`) binds the intent
      // to this turn: the turn's recording then carries the intent UID in
      // plan_id, which is how the intent graph attributes the turn's changes.
      // Without the variable the CLI stays a status-only update. Only
      // sessions this plugin started get it — the CLI rejects a declaration
      // for an unknown session, and a failed binding fails the whole update.
      // Terminal shells (no sessionID in the event) keep the human path.
      const sid = input?.sessionID;
      if (typeof sid === "string" && sid && t.isStarted(sid))
        output.env.ATOMIC_SESSION_ID = sid;
    },
  };
};

/** OpenCode v2 plugin: hooks registered on the context domains. */
const spawnHook = async (directory, json, verb) => {
  try {
    // `opencode run --standalone` tears down the whole process tree the
    // moment a turn completes; a foreground hook in flight would be killed
    // with it (SIGTERM, exit 143). An ignored-signal disposition survives
    // exec, so the recording already in progress always finishes. Graceful,
    // long-lived sessions are unaffected.
    const proc = Bun.spawn(
      [
        "sh",
        "-c",
        'trap "" TERM; exec atomic agent hooks opencode "$0" --foreground',
        verb,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", cwd: directory },
    );
    proc.stdin.write(json);
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
      proc.stdin.end(),
    ]);
    return { exitCode, stderr };
  } catch (error) {
    return { exitCode: 127, stderr: String(error) };
  }
};

const setupV2 = async (ctx, invoke) => {
  const directory = ctx.location?.directory;
  // Always register the hooks: one plugin instance loads per location, and a
  // repository that appears later must start recording without a reload. Each
  // dispatch re-checks repository presence, so a location with no Atomic
  // repository stays a pure no-op — no CLI spawn, no hook failures.
  if (typeof directory !== "string") return;
  const enabled = () => atomicEnabled(directory);
  // Domain hooks (prompt, tool execution) fire for every session the server
  // runs, not only sessions at this instance's location. Ownership is
  // resolved FRESH from Session.Info.location on every dispatch (passed to
  // the tracker as `authorize`) — never from a cache and never from a
  // fallback: a session that moved, or whose location cannot be resolved,
  // must never be recorded into this location's repository. Model/provider
  // metadata fetched alongside is presentation data, not ownership.
  const sessionLocation = async (sid) => {
    if (typeof sid !== "string" || !sid) return undefined;
    try {
      const info = await ctx.session.get({ sessionID: sid });
      return info?.location?.directory;
    } catch {
      return undefined;
    }
  };
  const authorize = async (sid) => (await sessionLocation(sid)) === directory;
  const t = createTracker(
    directory,
    invoke ?? ((json, verb) => spawnHook(directory, json, verb)),
    enabled,
    authorize,
  );
  const { enqueue, stopTurn, isStarted } = t;
  // The public event stream may not be scoped to this plugin instance's
  // location, so only track sessions that are known to belong to it. `known`
  // is a non-authoritative prefilter: every CLI dispatch re-authorizes with
  // a fresh session location, so stale entries can queue telemetry but can
  // never write a foreign session into this repository.
  const known = new Set();
  const own = (sid) => typeof sid === "string" && !!sid && known.has(sid);

  const toolBefore = (sid, tool, callID, args) =>
    enqueue(
      sid,
      "before-tool",
      async (state, timestamp) => {
        await t.beginTurn(sid, state, timestamp);
        if (!state.active) return;
        const dispatched = await t.hook(sid, "before-tool", {
          tool_name: tool,
          tool_call_id: callID,
          tool_input: args,
        }, timestamp);
        if (dispatched) state.tools.set(callID, { start: Date.parse(timestamp), args });
      },
      true,
    );
  const toolAfter = (sid, tool, callID, args, toolOutput, status, exit) =>
    enqueue(sid, "after-tool", async (state, timestamp) => {
      await t.beginTurn(sid, state, timestamp);
      if (!state.active) return;
      const saved = state.tools.get(callID);
      const truncated =
        toolOutput != null
          ? toolOutput.length > 2048
            ? toolOutput.slice(0, 2048) + "…"
            : toolOutput
          : undefined;
      await t.hook(sid, "after-tool", {
        tool_name: tool,
        tool_call_id: callID,
        tool_input: args,
        tool_output: truncated,
        file_path: args?.filePath || args?.path,
        exit_code: typeof exit === "number" ? exit : undefined,
        status,
        duration: saved
          ? Math.max(0, Date.parse(timestamp) - saved.start)
          : undefined,
      }, timestamp);
      state.tools.delete(callID);
    });

  try {
    await ctx.session.hook("prompt", async (event) => {
      const sid = event.sessionID;
      return enqueue(sid, "user-prompt", async (state, timestamp) => {
        if (!enabled()) return;
        let info;
        try {
          info = await ctx.session.get({ sessionID: sid });
        } catch {}
        // Prefilter while reading model metadata; every dispatch still
        // checks the current location independently.
        if (info?.location?.directory !== directory) return;
        known.add(sid);
        const model = info?.model?.id;
        await t.beginTurn(sid, state, timestamp, {
          prompt: (event.prompt?.text ?? "").trim() || undefined,
          ...(model ? { model, provider: info.model.providerID } : {}),
        });
      });
    });
    await ctx.tool.hook("execute.before", (event) => {
      known.add(event.sessionID);
      // Ownership is not decided here: the queued callback re-authorizes
      // immediately before the CLI invocation (see createTracker).
      return toolBefore(
        event.sessionID,
        event.tool,
        event.id,
        event.input ?? {},
      );
    });
    await ctx.tool.hook("execute.after", (event) => {
      known.add(event.sessionID);
      let toolOutput;
      if (event.status === "error") toolOutput = event.error?.message;
      else if (Array.isArray(event.result?.content))
        toolOutput = event.result.content
          .filter((c) => c?.type === "text")
          .map((c) => c.text)
          .join("\n");
      const exit = event.result?.metadata?.exit;
      return toolAfter(
        event.sessionID,
        event.tool,
        event.id,
        event.input ?? {},
        toolOutput,
        event.status ?? "completed",
        exit,
      );
    });
    await ctx.shell.hook("create.before", (event) => {
      if (!enabled()) return;
      // Scope environment injection by cwd, which is present even when the
      // host does not supply a session ID.
      const cwd = event.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd)) return;
      const fromRoot = relative(directory, cwd);
      if (
        fromRoot === ".." ||
        fromRoot.startsWith(`..${sep}`) ||
        isAbsolute(fromRoot)
      )
        return;
      event.env.ATOMIC_AGENT = "opencode";
      event.env.ATOMIC_AGENT_VERSION = ATOMIC_AGENT_VERSION;
      // Same session-context contract as the v1 `shell.env` hook: a started
      // session's shells carry ATOMIC_SESSION_ID so `atomic intent update
      // --status in_progress` binds the intent to the active turn instead of
      // degrading to a status-only update.
      const sid = event?.sessionID;
      if (typeof sid === "string" && sid && isStarted(sid))
        event.env.ATOMIC_SESSION_ID = sid;
    });
  } catch (error) {
    try {
      appendFileSync(
        `${directory}/.atomic/hook-errors.log`,
        `${new Date().toISOString()} v2-registration ${String(error)}\n`,
      );
    } catch {}
    return;
  }

  const controller = new AbortController();
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        const data = ev.data ?? {};
        const sid = data.sessionID;
        const loc = ev.location?.directory;
        if (loc !== undefined && loc !== directory) continue;
        const timestamp = eventTimestamp(ev.created);
        switch (ev.type) {
          case "session.inbox.enqueued":
          case "session.inbox.delivered":
            if (loc === directory && sid) known.add(sid);
            break;
          case "session.execution.started":
            if (own(sid))
              enqueue(
                sid,
                ev.type,
                (state, timestamp) => t.beginTurn(sid, state, timestamp),
                false,
                timestamp,
              );
            break;
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted":
          case "session.idle":
            if (own(sid))
              enqueue(sid, ev.type, (state, timestamp) => stopTurn(sid, state, timestamp),
                false, timestamp);
            break;
          case "session.status":
            if (own(sid) && data.status?.type === "idle")
              enqueue(sid, ev.type, (state, timestamp) => stopTurn(sid, state, timestamp),
                false, timestamp);
            break;
          case "session.step.started":
            if (!own(sid)) break;
            enqueue(sid, ev.type, async (state, timestamp) => {
              if (data.model?.id) state.model = data.model.id;
              if (data.model?.providerID)
                state.provider = data.model.providerID;
              await t.beginTurn(sid, state, timestamp);
              if (state.active) state.steps.add(ev.id);
            }, false, timestamp);
            break;
          case "session.step.ended":
          case "session.step.failed":
            if (own(sid))
              enqueue(sid, ev.type, (state) => {
                state.finishes.set(ev.id, {
                  tokens: data.tokens,
                  cost: data.cost,
                  reason: data.finish,
                });
              });
            break;
          case "session.reasoning.started":
            if (own(sid))
              enqueue(sid, ev.type, (state) => {
                state.reasoning.set(
                  `${data.assistantMessageID}:${data.ordinal}`,
                  { text: "", start: ev.created },
                );
              });
            break;
          case "session.reasoning.ended":
            if (own(sid))
              enqueue(sid, ev.type, (state) => {
                const key = `${data.assistantMessageID}:${data.ordinal}`;
                state.reasoning.set(key, {
                  ...(state.reasoning.get(key) ?? { start: undefined }),
                  text: data.text ?? "",
                  end: ev.created,
                });
              });
            break;
          case "session.text.ended":
            if (own(sid))
              enqueue(sid, ev.type, (state) => {
                state.text.set(
                  `${data.assistantMessageID}:${data.ordinal}`,
                  data.text ?? "",
                );
              });
            break;
          case "session.deleted":
            if (own(sid))
              enqueue(
                sid,
                ev.type,
                (_state, timestamp) => t.endSession(sid, timestamp),
                false,
                timestamp,
              );
            known.delete(sid);
            break;
        }
      }
    } catch {}
  })();
  return () => controller.abort();
};

/** Dual entrypoint: OpenCode v1 calls `server()`, v2 calls `setup()`. */
export default {
  id: "atomic-hooks",
  server: AtomicHooksPlugin,
  setup: setupV2,
};

export { setupV2 as AtomicHooksPluginV2 };
