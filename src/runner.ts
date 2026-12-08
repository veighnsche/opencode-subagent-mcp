import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition } from "./agents.js";
import { toOpencodeTools } from "./agents.js";
import { parseModel, type Config } from "./config.js";
import {
  ABORTED,
  type MessageWithParts,
  type OpencodeClient,
  type OpencodeEvent,
  type SessionInfo,
  type SessionStatus,
} from "./opencode/client.js";
import { buildRuleset, loadClaudePermissions, type PermissionMode } from "./permissions.js";
import { schemaProblem } from "./schema.js";
import {
  createWorktree,
  finalizeWorktree,
  type Worktree,
  type WorktreeOutcome,
} from "./worktree.js";

/** Longest provider backoff to sit through before failing the run instead. */
const MAX_RETRY_BACKOFF_MS = 2 * 60_000;

export type JobStatus = "running" | "completed" | "failed" | "stopped" | "max_turns";

export interface PermissionRequest {
  id: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
}

export type PermissionReply = { reply: "once" | "always" | "reject"; message?: string };

/** Bridges opencode to the MCP client: permission prompts and progress lines. */
export interface Host {
  askPermission(job: Job, request: PermissionRequest): Promise<PermissionReply>;
}

export interface Usage {
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  agentId: string;
  status: JobStatus;
  text: string;
  structured?: unknown;
  error?: string;
  turns: number;
  usage: Usage;
  model: string;
  durationMs: number;
  worktree?: WorktreeOutcome;
  fullOutputPath?: string;
}

export interface StartOptions {
  description: string;
  prompt: string;
  cwd: string;
  definition?: AgentDefinition;
  /** opencode agent (`general`, `explore`, `build`, `plan`, or a user-defined one). */
  opencodeAgent?: string;
  model?: string;
  permissionMode?: PermissionMode;
  isolation?: "worktree";
  tools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  effort?: string;
  schema?: Record<string, unknown>;
}

/** Tools subagents never get, matching native behaviour (no nested agents, no user questions). */
const ALWAYS_DISABLED = ["subagent", "question"];

/** How often a run is asked again when its answer is not the JSON its output_schema needs. */
const SCHEMA_RETRIES = 2;

/** Error for an agent adopted from disk whose last run never finished (the server restarted). */
const INTERRUPTED =
  'interrupted: the MCP server restarted while this agent was running. Continue it with send_message (e.g. "continue").';

export class Job {
  readonly id: string;
  status: JobStatus = "running";
  turns = 0;
  readonly startedAt = Date.now();
  finishedAt?: number;
  result?: RunResult;
  /** Progress sink of whichever MCP call is currently waiting on this job. */
  onProgress?: (message: string) => void;

  /** Server-side creation time floor for messages that belong to the current run. */
  promptedAt = 0;
  /** Session usage totals before the current run; usage is reported as the delta. */
  usageBase: Usage = emptyUsage();
  maxTurns?: number;
  hitMaxTurns = false;
  stopped = false;
  lastError?: string;
  /** Corrective prompts sent so far because the answer was not valid JSON. */
  schemaRetries = 0;
  /** Set by a corrective prompt: only a reply created after this settles the run. */
  followUpAt = 0;
  readonly seenParts = new Set<string>();
  private settle!: (r: RunResult) => void;
  done!: Promise<RunResult>;

  constructor(
    id: string,
    readonly description: string,
    public directory: string,
    readonly model: string,
    readonly permissionMode: PermissionMode,
    /** JSON Schema the final answer must satisfy (`output_schema`). */
    readonly schema: Record<string, unknown> | undefined,
    readonly ruleset: ReturnType<typeof buildRuleset>,
    public worktree?: Worktree,
    readonly repoCwd?: string,
  ) {
    this.id = id;
    this.reset();
  }

  reset(): void {
    this.status = "running";
    this.turns = 0;
    this.hitMaxTurns = false;
    this.stopped = false;
    this.lastError = undefined;
    this.schemaRetries = 0;
    this.followUpAt = 0;
    this.finishedAt = undefined;
    this.done = new Promise((resolve) => (this.settle = resolve));
  }

  finish(result: RunResult): void {
    this.status = result.status;
    this.result = result;
    this.finishedAt = Date.now();
    this.settle(result);
  }
}

export class Runner {
  private readonly jobs = new Map<string, Job>();
  /** Session id (including opencode child sessions) → owning job. */
  private readonly owners = new Map<string, Job>();
  private readonly handledPermissions = new Set<string>();
  /** Tool call id → tool name, from `session.tool.input.started`. */
  private readonly toolNames = new Map<string, string>();
  private readonly finalizing = new Set<string>();
  private poller?: NodeJS.Timeout;

  constructor(
    private readonly config: Config,
    private readonly client: () => Promise<OpencodeClient>,
    private readonly host: Host,
  ) {}

  list(): Job[] {
    return [...this.jobs.values()];
  }

  private running(): number {
    return this.list().filter((j) => j.status === "running").length;
  }

  async start(opts: StartOptions): Promise<Job> {
    if (this.running() >= this.config.maxConcurrent) {
      throw new Error(`too many running agents (maxConcurrent=${this.config.maxConcurrent})`);
    }
    const oc = await this.client();
    const def = opts.definition;
    const isolation = opts.isolation ?? def?.isolation;
    const mode = opts.permissionMode ?? def?.permissionMode ?? this.config.defaultPermissionMode;
    const model = opts.model ?? def?.model ?? this.config.defaultModel;

    const worktree = isolation
      ? await createWorktree(opts.cwd, `agent-${randomBytes(4).toString("hex")}`)
      : undefined;
    const directory = worktree?.cwd ?? opts.cwd;

    // Claude-style tool lists become opencode permissions: a denied permission hides the tool.
    const allow = opts.tools ?? def?.tools;
    const ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(worktree?.repoRoot ?? opts.cwd),
      isolated: Boolean(worktree),
      disallowedTools: [
        ...toOpencodeTools([...(def?.disallowedTools ?? []), ...(opts.disallowedTools ?? [])]),
        ...ALWAYS_DISABLED,
      ],
      ...(allow?.length && {
        allowedTools: toOpencodeTools(allow).filter((t) => !ALWAYS_DISABLED.includes(t)),
      }),
    });

    const system = [
      def?.prompt,
      worktree &&
        `You are working in an isolated git worktree at ${worktree.path} (branch ${worktree.branch}, ` +
          `based on ${worktree.baseRef}). Stay inside it. Commit your work there when it is complete.`,
      opts.schema && schemaInstructions(opts.schema),
    ]
      .filter(Boolean)
      .join("\n\n");

    const { providerID, modelID } = parseModel(model);
    const effort = opts.effort ?? def?.effort;
    const session = await oc.createSession(directory, {
      description: opts.description,
      permissions: ruleset,
      agent: opts.opencodeAgent ?? "general",
      model: { providerID, id: modelID, ...(effort && { variant: effort }) },
    });
    if (system) await oc.setInstructions(session.id, system);
    const job = new Job(
      session.id,
      opts.description,
      directory,
      model,
      mode,
      opts.schema,
      ruleset,
      worktree,
      opts.cwd,
    );
    job.maxTurns = opts.maxTurns ?? def?.maxTurns;
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    await this.send(
      job,
      opts.schema
        ? `${opts.prompt}\n\nEnd with only the JSON your instructions' output schema asks for.`
        : opts.prompt,
    );
    return job;
  }

  /**
   * Returns the job for an agent id, loading it from its opencode session when it belongs to an
   * earlier MCP process. Adopted sessions are not running here, so their state is derived from
   * their stored messages. Throws when opencode has no such session.
   */
  async adopt(agentId: string): Promise<Job> {
    const known = this.jobs.get(agentId);
    if (known) return known;
    const oc = await this.client();
    let session: SessionInfo;
    try {
      session = await oc.getSession(agentId);
    } catch {
      throw new Error(`unknown agent ${agentId}`);
    }
    const mode = this.config.defaultPermissionMode;
    const ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(session.directory),
      isolated: false,
      disallowedTools: ALWAYS_DISABLED,
    });
    const job = new Job(
      session.id,
      session.title,
      session.directory,
      this.config.defaultModel,
      mode,
      undefined,
      ruleset,
    );
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    await this.settleAdopted(oc, job);
    return job;
  }

  /**
   * Finishes an adopted job from its stored messages: a final assistant message that completed
   * normally goes through the normal completion path, anything else (unfinished or unanswered)
   * finished as stopped with an interruption error, since the server running it is gone.
   */
  private async settleAdopted(oc: OpencodeClient, job: Job): Promise<void> {
    const messages = await oc.recentMessages(job.id).catch(() => []);
    const last = messages.at(-1);
    const completed = last?.info.role === "assistant" && Boolean(last.info.time?.completed);
    if (!completed) job.stopped = true;
    await this.complete(job, completed ? undefined : INTERRUPTED, messages);
  }

  /** Resumes an agent with a new message, keeping its full history (SendMessage parity). */
  async resume(agentId: string, message: string, maxTurns?: number): Promise<Job> {
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      throw new Error(`agent ${agentId} is still running; wait for it or stop it first`);
    }
    if (job.worktree && !job.result?.worktree?.kept) {
      // The worktree was cleaned up because it had no changes; give the agent a fresh one.
      job.worktree = await createWorktree(
        job.repoCwd ?? job.worktree.repoRoot,
        job.worktree.path.split("/").pop()!,
      );
      job.directory = job.worktree.cwd;
    }
    job.reset();
    job.maxTurns = maxTurns ?? job.maxTurns;
    await this.send(job, message);
    return job;
  }

  /** Prompts the session; a corrective follow-up within the same run keeps the run's usage base. */
  private async send(job: Job, text: string, followUp = false): Promise<void> {
    const oc = await this.client();
    if (followUp) {
      job.followUpAt = Date.now() - 1_000;
    } else {
      job.usageBase = sessionUsage(await oc.getSession(job.id));
      job.promptedAt = Date.now() - 1_000;
    }
    this.ensurePoller();
    try {
      await oc.prompt(job.id, text);
    } catch (err) {
      await this.complete(job, (err as Error).message);
    }
  }

  async stop(agentId: string): Promise<Job> {
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      job.stopped = true;
      await (await this.client()).abort(job.id);
      await this.complete(job);
    }
    return job;
  }

  // ---- event handling -------------------------------------------------------------------

  handleEvent(event: OpencodeEvent): void {
    const props = event.properties;
    const sessionID = props.sessionID as string | undefined;
    switch (event.type) {
      case "session.created": {
        const parent = typeof props.parentID === "string" && this.owners.get(props.parentID);
        if (sessionID && parent) this.owners.set(sessionID, parent);
        return;
      }
      case "permission.asked":
        void this.handlePermission(props);
        return;
      case "session.step.ended":
        this.handleStep(props.sessionID as string, props.assistantMessageID as string);
        return;
      case "session.tool.input.started":
        this.toolNames.set(props.id as string, props.name as string);
        return;
      case "session.tool.called":
      case "session.tool.failed":
        this.handleTool(event.type, props);
        return;
      case "session.step.failed":
      case "session.execution.failed": {
        const job = sessionID ? this.owners.get(sessionID) : undefined;
        const err = props.error as { type?: string; message?: string } | undefined;
        if (job && job.id === sessionID && err) {
          const message = err.message ?? err.type ?? "unknown error";
          job.lastError =
            err.type === "provider.no-route" || /model (not found|unavailable)/i.test(message)
              ? `${message.split("\n")[0]} Check the model name (\`opencode models\` lists them) and that its provider is logged in (\`opencode auth login\`).`
              : message;
        }
        if (event.type === "session.execution.failed" && sessionID) this.maybeComplete(sessionID);
        return;
      }
      case "session.retry.scheduled": {
        const err = props.error as { message?: string } | undefined;
        if (sessionID) {
          this.handleRetry(sessionID, {
            type: "retry",
            attempt: props.attempt as number | undefined,
            message: err?.message,
            next: props.at as number | undefined,
          });
        }
        return;
      }
      case "session.execution.succeeded":
      case "session.execution.interrupted":
      case "session.idle":
        if (sessionID) this.maybeComplete(sessionID);
        return;
      case "session.status": {
        const status = props.status as SessionStatus | undefined;
        if (!sessionID) return;
        if (status?.type === "idle") this.maybeComplete(sessionID);
        if (status?.type === "retry") this.handleRetry(sessionID, status);
        return;
      }
    }
  }

  /** Called after the event stream (re)connects: pick up prompts and completions we missed. */
  async resync(): Promise<void> {
    for (const job of this.list()) {
      if (job.status === "running") this.maybeComplete(job.id);
    }
  }

  private handleStep(sessionID: string, messageID: string): void {
    const job = this.owners.get(sessionID);
    if (!job || job.status !== "running" || sessionID !== job.id) return;
    const key = `step:${messageID}`;
    if (job.seenParts.has(key)) return;
    job.seenParts.add(key);
    job.turns++;
    if (job.maxTurns && job.turns >= job.maxTurns && !job.hitMaxTurns) {
      job.hitMaxTurns = true;
      void this.client().then((oc) => oc.abort(job.id));
    }
  }

  private handleTool(type: string, props: Record<string, unknown>): void {
    const job = this.owners.get(props.sessionID as string);
    if (!job || job.status !== "running") return;
    const id = props.id as string;
    const key = `${id}:${type}`;
    if (job.seenParts.has(key)) return;
    job.seenParts.add(key);
    const name = this.toolNames.get(id) ?? "tool";
    if (type === "session.tool.failed") {
      this.toolNames.delete(id);
      job.onProgress?.(`${name} (failed)`);
      return;
    }
    const detail = summarizeInput(props.input as Record<string, unknown> | undefined);
    job.onProgress?.(`${name}${detail ? `: ${detail}` : ""}`);
  }

  private async handlePermission(props: Record<string, unknown>): Promise<void> {
    const sessionID = props.sessionID as string;
    const job = this.owners.get(sessionID);
    if (!job || typeof props.id !== "string" || this.handledPermissions.has(props.id)) return;
    const req: PermissionRequest = {
      id: props.id,
      permission: String(props.action),
      patterns: (props.resources as string[] | undefined) ?? [],
      metadata: (props.metadata as Record<string, unknown> | undefined) ?? {},
      always: (props.save as string[] | undefined) ?? [],
    };
    this.handledPermissions.add(req.id);
    let reply: PermissionReply;
    try {
      reply = await this.host.askPermission(job, req);
    } catch (err) {
      reply = {
        reply: "reject",
        message: `Permission prompt unavailable: ${(err as Error).message}`,
      };
    }
    try {
      await (await this.client()).replyPermission(sessionID, req.id, reply.reply, reply.message);
    } catch {
      // The request may already be gone (session aborted); nothing to do.
    }
  }

  private ensurePoller(): void {
    if (this.poller) return;
    // Safety net for missed idle events: SSE can drop between reconnects.
    this.poller = setInterval(() => {
      const running = this.list().filter((j) => j.status === "running");
      if (!running.length) {
        clearInterval(this.poller);
        this.poller = undefined;
        return;
      }
      for (const job of running) this.maybeComplete(job.id);
    }, 15_000);
    this.poller.unref();
  }

  private maybeComplete(sessionID: string): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || this.finalizing.has(job.id)) return;
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        const busy = (await oc.status())[job.id];
        if (busy?.type === "retry") {
          this.finalizing.delete(job.id);
          this.handleRetry(job.id, busy);
          return;
        }
        if (busy && busy.type !== "idle") return;
        const messages = await this.runMessages(oc, job);
        const last = messages.at(-1);
        const settled =
          last?.info.role === "assistant" &&
          (last.info.time?.created ?? 0) >= job.followUpAt &&
          (last.info.time?.completed || last.info.error);
        // Errors raised before the model answers (unknown model, provider not logged in) come
        // as session.execution.failed; the run then ends without an assistant reply.
        if (!settled && !job.stopped && !job.lastError) return;
        await this.complete(job, undefined, messages);
      } catch {
        // Retry on the next idle event or poll.
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  /**
   * opencode retries provider errors on its own, silently and for as long as the provider
   * asks. Short backoffs are reported as progress; errors that need the user (an exhausted
   * subscription limit) or a long backoff fail the run so the caller can fall back.
   */
  private handleRetry(sessionID: string, status: Extract<SessionStatus, { type: "retry" }>): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || job.stopped || this.finalizing.has(job.id)) return;
    const message = status.message ?? "provider error";
    const backoff = (status.next ?? 0) - Date.now();
    if (!status.action?.reason && backoff <= MAX_RETRY_BACKOFF_MS) {
      job.onProgress?.(
        `retrying after a provider error (attempt ${status.attempt ?? 1}): ${message}`,
      );
      return;
    }
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        await oc.abort(job.id).catch(() => undefined);
        await this.complete(
          job,
          `The model provider is unavailable: ${message}. Retry later or use a native subagent.`,
        );
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  private async runMessages(oc: OpencodeClient, job: Job): Promise<MessageWithParts[]> {
    const recent = await oc.recentMessages(job.id);
    return recent.filter((m) => (m.info.time?.created ?? 0) >= job.promptedAt);
  }

  private async complete(job: Job, failure?: string, messages?: MessageWithParts[]): Promise<void> {
    if (job.status !== "running") return;
    const oc = await this.client();
    messages ??= await this.runMessages(oc, job).catch(() => []);
    const assistant = messages.filter((m) => m.info.role === "assistant");
    const total = await oc
      .getSession(job.id)
      .then(sessionUsage)
      .catch(() => job.usageBase);
    const usage = Object.fromEntries(
      Object.entries(total).map(([k, v]) => [k, v - job.usageBase[k as keyof Usage]]),
    ) as unknown as Usage;
    let text = "";
    for (const m of assistant.toReversed()) {
      text = m.parts
        .filter((p) => p.type === "text" && !p.synthetic && p.text)
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) break;
    }
    const last = assistant.at(-1)?.info;
    const aborted = last?.error?.name === ABORTED;
    let errorText =
      failure ??
      (aborted ? undefined : (last?.error?.data?.message ?? last?.error?.name)) ??
      job.lastError;

    let structured: unknown;
    let schemaFailed = false;
    if (job.schema && !job.stopped && !job.hitMaxTurns && !errorText) {
      const parsed = parseJsonAnswer(text);
      const problem =
        parsed === undefined ? "it is not valid JSON" : schemaProblem(parsed.value, job.schema);
      if (!problem) {
        structured = parsed!.value;
      } else if (job.schemaRetries < SCHEMA_RETRIES) {
        job.schemaRetries++;
        await this.send(job, schemaCorrection(problem, job.schema), true);
        return;
      } else {
        schemaFailed = true;
        errorText = `The final answer does not fit the requested output_schema: ${problem}.`;
      }
    }

    const status: JobStatus = job.stopped
      ? "stopped"
      : job.hitMaxTurns
        ? "max_turns"
        : errorText && (!text || schemaFailed)
          ? "failed"
          : "completed";

    let worktree: WorktreeOutcome | undefined;
    if (job.worktree) {
      worktree = await finalizeWorktree(job.worktree).catch(() => undefined);
    }

    let fullOutputPath: string | undefined;
    if (text.length > this.config.maxResultChars) {
      const dir = join(tmpdir(), "opencode-subagent-mcp");
      await mkdir(dir, { recursive: true });
      fullOutputPath = join(dir, `${job.id}-${Date.now()}.md`);
      await writeFile(fullOutputPath, text);
      text = `${text.slice(0, this.config.maxResultChars)}\n\n[truncated; full output: ${fullOutputPath}]`;
    }

    job.finish({
      agentId: job.id,
      status,
      text,
      ...(structured !== undefined && { structured }),
      ...(errorText && { error: errorText }),
      turns: job.turns,
      usage,
      model: last?.providerID && last.modelID ? `${last.providerID}/${last.modelID}` : job.model,
      durationMs: Date.now() - job.startedAt,
      ...(worktree && { worktree }),
      ...(fullOutputPath && { fullOutputPath }),
    });
  }
}

function emptyUsage(): Usage {
  return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function sessionUsage(s: SessionInfo): Usage {
  return {
    cost: s.cost ?? 0,
    input: s.tokens?.input ?? 0,
    output: s.tokens?.output ?? 0,
    reasoning: s.tokens?.reasoning ?? 0,
    cacheRead: s.tokens?.cache.read ?? 0,
    cacheWrite: s.tokens?.cache.write ?? 0,
  };
}

function schemaCorrection(problem: string, schema: Record<string, unknown>): string {
  return (
    `Your last message does not fit the required output schema (${problem}). Reply again with ` +
    `only a JSON value that satisfies this JSON Schema, with no other text and no code fences:\n` +
    JSON.stringify(schema)
  );
}

/** opencode 2.x has no structured-output prompt option, so the schema goes in the instructions. */
function schemaInstructions(schema: Record<string, unknown>): string {
  return (
    "When you are done, your final message must be only a JSON value that satisfies this JSON " +
    `Schema, with no other text and no code fences:\n${JSON.stringify(schema)}`
  );
}

/** Parses a final answer as JSON, tolerating a surrounding code fence; undefined if it is not JSON. */
export function parseJsonAnswer(text: string): { value: unknown } | undefined {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  try {
    return { value: JSON.parse(fenced ? fenced[1]! : trimmed) };
  } catch {
    return undefined;
  }
}

function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["command", "filePath", "path", "pattern", "url", "query", "description"]) {
    const v = input[key];
    if (typeof v === "string" && v) return v.length > 120 ? `${v.slice(0, 117)}...` : v;
  }
  return "";
}
