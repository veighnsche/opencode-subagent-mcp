import type { PermissionRule } from "../permissions.js";

/**
 * Client for the opencode v2 HTTP API (`/api/...`, opencode 2.x). It adapts v2 sessions,
 * messages and events to the small shapes the runner works with, so the runner does not
 * depend on the wire format.
 */

/** A session's run state; `retry` means opencode is backing off after a provider error. */
export type SessionStatus =
  | { type: "idle" }
  | { type: "busy" }
  | {
      type: "retry";
      attempt?: number;
      message?: string;
      /** Epoch ms of the next attempt. */
      next?: number;
      /** Set for errors that need the user, such as an exhausted subscription limit. */
      action?: { reason?: string };
    };

/** One event from `/api/event`: its type and its `data` payload. */
export interface OpencodeEvent {
  id?: string;
  directory?: string;
  type: string;
  properties: Record<string, unknown>;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface MessageInfo {
  id: string;
  sessionID: string;
  role: "user" | "assistant";
  time?: { created: number; completed?: number };
  cost?: number;
  tokens?: TokenUsage;
  finish?: string;
  modelID?: string;
  providerID?: string;
  error?: { name: string; data?: { message?: string } };
}

export interface MessagePart {
  id: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  tool?: string;
  state?: { status: string; title?: string; input?: Record<string, unknown> };
}

export interface MessageWithParts {
  info: MessageInfo;
  parts: MessagePart[];
}

export interface SessionInfo {
  id: string;
  directory: string;
  title: string;
  parentID?: string;
  cost?: number;
  tokens?: TokenUsage;
}

export interface AgentInfo {
  name: string;
  mode: string;
  description?: string;
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface CreateSessionBody {
  /** Shown as the agent's description when the session is adopted after a restart. */
  description: string;
  permissions: PermissionRule[];
  agent: string;
  model: ModelRef;
  parentID?: string;
}

/** Name of the session instruction entry that carries the subagent's system prompt. */
const INSTRUCTIONS_KEY = "opencode-subagent-mcp";

/** Error name the runner treats as a user abort rather than a failure. */
export const ABORTED = "MessageAbortedError";

interface V2Error {
  type: string;
  message: string;
}

interface V2Session {
  id: string;
  parentID?: string;
  title?: string;
  cost?: number;
  tokens?: TokenUsage;
  metadata?: Record<string, unknown>;
  location: { directory: string };
}

type V2Message =
  | { id: string; type: "user"; time: { created: number }; text: string }
  | {
      id: string;
      type: "assistant";
      time: { created: number; completed?: number };
      model?: { id: string; providerID: string };
      content: V2Content[];
      finish?: string;
      cost?: number;
      tokens?: TokenUsage;
      error?: V2Error;
    }
  | {
      id: string;
      type: "idle";
      time: { created: number };
      outcome: "succeeded" | "failed" | "interrupted";
      error?: V2Error;
    }
  | { id: string; type: string; time: { created: number } };

type V2Content =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      state: { status: string; input?: unknown; error?: V2Error };
    };

export class OpencodeClient {
  private readonly auth: string;

  constructor(
    readonly baseUrl: string,
    password: string,
  ) {
    this.auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: {
        authorization: this.auth,
        ...(opts.body !== undefined && { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`opencode ${method} ${url.pathname}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  info(): Promise<{ version: string }> {
    return this.request("GET", "/api/info");
  }

  async createSession(directory: string, body: CreateSessionBody): Promise<SessionInfo> {
    const res = await this.request<{ data: V2Session }>("POST", "/api/session", {
      body: {
        location: { directory },
        agent: body.agent,
        model: body.model,
        permissions: body.permissions,
        metadata: { description: body.description, source: "opencode-subagent-mcp" },
        ...(body.parentID && { parentID: body.parentID }),
      },
    });
    return toSession(res.data);
  }

  async getSession(sessionID: string): Promise<SessionInfo> {
    const res = await this.request<{ data: V2Session }>("GET", `/api/session/${sessionID}`);
    return toSession(res.data);
  }

  /** Sets the session's extra system instructions (the subagent's own prompt). */
  async setInstructions(sessionID: string, text: string): Promise<void> {
    await this.request(
      "PUT",
      `/api/experimental/session/${sessionID}/instructions/entries/${INSTRUCTIONS_KEY}`,
      { body: { value: text } },
    );
  }

  /** Queues a user message; returns once opencode accepted it, not when the run ends. */
  async prompt(sessionID: string, text: string): Promise<void> {
    await this.request("POST", `/api/session/${sessionID}/prompt`, { body: { text } });
  }

  async abort(sessionID: string): Promise<boolean> {
    const res = await this.request<{ interrupted: boolean }>(
      "POST",
      `/api/session/${sessionID}/interrupt`,
    );
    return res.interrupted;
  }

  /**
   * The newest messages, oldest first, adapted to the runner's shape. A run's `idle` marker
   * is folded into the assistant message before it (an interrupted or failed run marks it
   * with an error); a run that failed before the model answered becomes an assistant message
   * that carries only the error.
   */
  async recentMessages(sessionID: string, limit = 50): Promise<MessageWithParts[]> {
    const res = await this.request<{ data: V2Message[] }>(
      "GET",
      `/api/session/${sessionID}/message`,
      { query: { limit: String(limit) } },
    );
    const raw = res.data.toSorted((a, b) => a.time.created - b.time.created);
    const out: MessageWithParts[] = [];
    for (const m of raw) {
      if (m.type === "user" && "text" in m) {
        out.push({
          info: { id: m.id, sessionID, role: "user", time: { created: m.time.created } },
          parts: [{ id: `${m.id}:text`, type: "text", text: m.text }],
        });
      } else if (m.type === "assistant" && "content" in m) {
        out.push(toAssistant(sessionID, m));
      } else if (m.type === "idle" && "outcome" in m) {
        const error: MessageInfo["error"] =
          m.outcome === "interrupted"
            ? { name: ABORTED }
            : m.outcome === "failed"
              ? { name: m.error?.type ?? "Error", data: { message: m.error?.message } }
              : undefined;
        const last = out.at(-1);
        if (last?.info.role === "assistant") {
          last.info.time = {
            created: last.info.time?.created ?? m.time.created,
            completed: m.time.created,
          };
          if (error && !last.info.error) last.info.error = error;
        } else if (error) {
          out.push({
            info: {
              id: m.id,
              sessionID,
              role: "assistant",
              time: { created: m.time.created, completed: m.time.created },
              error,
            },
            parts: [],
          });
        }
      }
    }
    return out;
  }

  /** Run state of every running session; sessions not listed are idle. */
  async status(): Promise<Record<string, SessionStatus>> {
    const res = await this.request<{ data: Record<string, { type: string }> }>(
      "GET",
      "/api/session/active",
    );
    return Object.fromEntries(Object.keys(res.data).map((id) => [id, { type: "busy" as const }]));
  }

  /**
   * Agents available in `directory`. opencode answers with an empty list while it is still
   * loading a directory it has not seen yet, so an empty answer is retried for a few seconds.
   */
  async agents(directory: string, waitMs = 5_000): Promise<AgentInfo[]> {
    const deadline = Date.now() + waitMs;
    for (let delay = 100; ; delay = Math.min(delay * 2, 1_000)) {
      const res = await this.request<{
        data: { id: string; mode: string; hidden: boolean; description?: string }[];
      }>("GET", "/api/agent", { query: { "location[directory]": directory } });
      if (res.data.length || Date.now() + delay > deadline) {
        return res.data
          .filter((a) => !a.hidden)
          .map((a) => ({ name: a.id, mode: a.mode, description: a.description }));
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    reply: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    await this.request("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
      body: { decision: reply, ...(message && { message }) },
    });
  }

  /**
   * Streams `/api/event` until `signal` aborts, reconnecting on failure.
   * `onConnect` fires after each (re)connect so callers can resync missed state.
   */
  async streamEvents(
    onEvent: (event: OpencodeEvent) => void,
    signal: AbortSignal,
    onConnect?: () => void,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        const res = await fetch(new URL("/api/event", this.baseUrl), {
          headers: { authorization: this.auth, accept: "text/event-stream" },
          signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream: ${res.status}`);
        onConnect?.();
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk as Uint8Array, { stream: true });
          let sep: number;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            const data = frame
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const parsed = parseEvent(data);
            if (parsed) onEvent(parsed);
          }
        }
      } catch {
        if (signal.aborted) return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function toSession(s: V2Session): SessionInfo {
  const description = s.metadata?.description;
  return {
    id: s.id,
    directory: s.location.directory,
    title: typeof description === "string" ? description : (s.title ?? s.id),
    ...(s.parentID && { parentID: s.parentID }),
    cost: s.cost,
    tokens: s.tokens,
  };
}

function toAssistant(
  sessionID: string,
  m: Extract<V2Message, { type: "assistant" }>,
): MessageWithParts {
  const parts: MessagePart[] = [];
  m.content.forEach((c, i) => {
    if (c.type === "text") parts.push({ id: `${m.id}:${i}`, type: "text", text: c.text });
    else if (c.type === "tool") {
      parts.push({
        id: c.id,
        type: "tool",
        tool: c.name,
        state: {
          status: c.state.status,
          ...(isRecord(c.state.input) && { input: c.state.input }),
        },
      });
    }
  });
  return {
    info: {
      id: m.id,
      sessionID,
      role: "assistant",
      time: { created: m.time.created, ...(m.time.completed && { completed: m.time.completed }) },
      cost: m.cost,
      tokens: m.tokens,
      finish: m.finish,
      ...(m.model && { modelID: m.model.id, providerID: m.model.providerID }),
      ...(m.error && { error: { name: m.error.type, data: { message: m.error.message } } }),
    },
    parts,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseEvent(data: string): OpencodeEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || typeof raw.type !== "string") return undefined;
  const location = raw.location as { directory?: string } | undefined;
  return {
    ...(typeof raw.id === "string" && { id: raw.id }),
    ...(location?.directory && { directory: location.directory }),
    type: raw.type,
    properties: isRecord(raw.data) ? raw.data : {},
  };
}
