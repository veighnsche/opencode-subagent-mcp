import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** opencode v2 permission rule; the last matching rule wins. */
export interface PermissionRule {
  /** Permission (tool) name, e.g. `shell`, `edit`, `read`, or `*`. */
  action: string;
  /** Glob matched against the command, path or URL. */
  resource: string;
  effect: "allow" | "ask" | "deny";
}

/** Mirrors Claude Code's permission modes. */
export type PermissionMode = "default" | "acceptEdits" | "auto" | "bypassPermissions" | "plan";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "plan",
];

export interface ClaudePermissionLists {
  allow: string[];
  ask: string[];
  deny: string[];
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Translates one Claude Code permission entry (e.g. `Bash(git push:*)`, `Read(./.env)`)
 * into opencode rules. Entries without an opencode equivalent (MCP tools etc.) yield [].
 */
export function translateClaudeRule(
  entry: string,
  effect: PermissionRule["effect"],
): PermissionRule[] {
  const match = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(entry.trim());
  if (!match) return [];
  const tool = match[1]!;
  const spec = match[2];

  if (tool === "Bash") {
    return [{ action: "shell", resource: bashPattern(spec), effect }];
  }
  if (EDIT_TOOLS.has(tool)) {
    return [{ action: "edit", resource: pathPattern(spec), effect }];
  }
  if (tool === "Read") {
    return [{ action: "read", resource: pathPattern(spec), effect }];
  }
  if (tool === "WebFetch") {
    const domain = spec?.startsWith("domain:") ? spec.slice("domain:".length) : undefined;
    return [{ action: "webfetch", resource: domain ? `*${domain}*` : "*", effect }];
  }
  if (tool === "WebSearch") {
    return [{ action: "websearch", resource: "*", effect }];
  }
  return [];
}

function bashPattern(spec: string | undefined): string {
  if (!spec || spec === "*") return "*";
  // Claude's legacy prefix syntax `cmd:*` means "cmd followed by anything".
  if (spec.endsWith(":*")) return `${spec.slice(0, -2)} *`;
  return spec;
}

function pathPattern(spec: string | undefined): string {
  if (!spec || spec === "*" || spec === "**") return "*";
  if (spec.startsWith("//")) return spec.slice(1);
  if (spec.startsWith("~/")) return join(homedir(), spec.slice(2));
  if (spec.startsWith("./")) return spec.slice(2);
  return spec;
}

/**
 * Destructive or hard-to-undo bash commands that must ask even in `auto` mode.
 *
 * opencode matches these glob-like patterns against the command string with
 * `*` = any characters and `?` = one character, anchored at both ends, and the
 * last matching rule wins. They are appended after the allow-all baseline but
 * before the user's Claude allow rules, so an explicit user allow (e.g.
 * `Bash(git push:*)`) still overrides them. Patterns are intentionally broader
 * than the exact invocations we care about; a false positive only prompts.
 */
export const AUTO_MODE_DANGEROUS_BASH_PATTERNS: readonly string[] = [
  // Recursive and/or forced deletes.
  "rm -rf*",
  "rm -fr*",
  "rm -r -f*",
  "rm -f -r*",
  "rm -Rf*",
  "rm -fR*",
  "rm --recursive*",
  "rm -r *",
  "rm -R *",
  "rm * -rf*",
  "rm * -fr*",
  // Force pushes, including flags placed after the remote.
  "git push -f*",
  "git push *--force*",
  "git push * -f*",
  // Hard resets.
  "git reset --hard*",
  "git reset *--hard*",
  // Forced clean.
  "git clean -f*",
  "git clean * -f*",
  "git clean --force*",
  // Discarding worktree changes.
  "git checkout -- *",
  "git checkout -f*",
  "git restore *",
  // Piping downloads straight into a shell.
  "curl * | sh*",
  "curl * | bash*",
  "curl * | zsh*",
  "wget * | sh*",
  "wget * | bash*",
  "wget * | zsh*",
  // Privilege escalation and dangerous disk/permission commands.
  "sudo *",
  "chmod -R*",
  "chmod * -R*",
  "chmod --recursive*",
  "chown -R*",
  "chown * -R*",
  "chown --recursive*",
  "dd *",
  "mkfs*",
  // Publishing packages.
  "npm publish*",
  "pnpm publish*",
];

/** Baseline rules for a mode, before the user's Claude allow/ask/deny lists are applied. */
export function modeBaseline(mode: PermissionMode): PermissionRule[] {
  const all = (effect: PermissionRule["effect"]): PermissionRule => ({
    action: "*",
    resource: "*",
    effect,
  });
  switch (mode) {
    case "bypassPermissions":
      return [all("allow")];
    case "auto":
      // No classifier exists on the opencode side; auto approximates to "allow unless a
      // Claude ask/deny rule says otherwise". Only destructive bash commands ask (paths
      // outside the project are allowed); user allow rules appended later override them.
      return [
        all("allow"),
        ...AUTO_MODE_DANGEROUS_BASH_PATTERNS.map((resource): PermissionRule => ({
          action: "shell",
          resource,
          effect: "ask",
        })),
      ];
    case "acceptEdits":
      return [
        all("allow"),
        { action: "shell", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "default":
      return [
        all("allow"),
        { action: "edit", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "plan":
      return [
        all("allow"),
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "deny" },
      ];
  }
}

export interface BuildRulesetOptions {
  mode: PermissionMode;
  claude: ClaudePermissionLists;
  /** Worktree isolation: anything outside the worktree is denied outright. */
  isolated: boolean;
  /** Permission names to disable entirely (Claude's `disallowedTools`, mapped to opencode). */
  disallowedTools?: string[];
  /**
   * Allowlist of permission names (Claude's `tools`, mapped to opencode). Every other
   * permission is denied, including tools opencode adds later.
   */
  allowedTools?: string[];
}

/**
 * Builds the session ruleset. Order encodes Claude's precedence (deny > ask > allow):
 * baseline, then allow, then ask, then deny, then isolation.
 */
export function buildRuleset(opts: BuildRulesetOptions): PermissionRule[] {
  const rules = [...modeBaseline(opts.mode)];
  if (opts.mode !== "bypassPermissions" && opts.mode !== "plan") {
    rules.push(...opts.claude.allow.flatMap((e) => translateClaudeRule(e, "allow")));
  }
  if (opts.mode !== "bypassPermissions") {
    rules.push(...opts.claude.ask.flatMap((e) => translateClaudeRule(e, "ask")));
  }
  rules.push(...opts.claude.deny.flatMap((e) => translateClaudeRule(e, "deny")));
  for (const tool of opts.disallowedTools ?? []) {
    rules.push({ action: tool, resource: "*", effect: "deny" });
  }
  if (opts.isolated) {
    rules.push({ action: "external_directory", resource: "*", effect: "deny" });
  }
  return opts.allowedTools?.length ? restrictTo(rules, opts.allowedTools) : rules;
}

/**
 * Denies every permission outside `allowed` while keeping how the earlier rules treat the
 * allowed ones: after a trailing deny-all, each earlier rule that applies to an allowed
 * permission (by name or through `*`) is repeated for that permission, in order.
 * `external_directory` guards paths rather than a tool, so it always stays as it was.
 */
export function restrictTo(rules: PermissionRule[], allowed: string[]): PermissionRule[] {
  const names = [...new Set([...allowed, "external_directory"])];
  const out: PermissionRule[] = [...rules, { action: "*", resource: "*", effect: "deny" }];
  for (const rule of rules) {
    for (const name of names) {
      if (rule.action === name || rule.action === "*") out.push({ ...rule, action: name });
    }
  }
  return out;
}

/** Reads and merges permission lists from user, project and local Claude settings. */
export async function loadClaudePermissions(projectDir: string): Promise<ClaudePermissionLists> {
  const files = [
    join(homedir(), ".claude", "settings.json"),
    join(projectDir, ".claude", "settings.json"),
    join(projectDir, ".claude", "settings.local.json"),
  ];
  const merged: ClaudePermissionLists = { allow: [], ask: [], deny: [] };
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    const perms = (
      parsed as { permissions?: Partial<Record<keyof ClaudePermissionLists, unknown>> }
    ).permissions;
    if (!perms) continue;
    for (const key of ["allow", "ask", "deny"] as const) {
      const list = perms[key];
      if (Array.isArray(list)) merged[key].push(...list.filter((v) => typeof v === "string"));
    }
  }
  return merged;
}
