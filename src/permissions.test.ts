import { describe, expect, it } from "vitest";
import {
  AUTO_MODE_DANGEROUS_BASH_PATTERNS,
  buildRuleset,
  restrictTo,
  modeBaseline,
  translateClaudeRule,
} from "./permissions.js";

describe("translateClaudeRule", () => {
  it("maps Bash prefix syntax", () => {
    expect(translateClaudeRule("Bash(git push:*)", "deny")).toEqual([
      { action: "shell", resource: "git push *", effect: "deny" },
    ]);
  });

  it("maps edit-like tools to the edit permission", () => {
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
      expect(translateClaudeRule(`${tool}(./src/**)`, "ask")).toEqual([
        { action: "edit", resource: "src/**", effect: "ask" },
      ]);
    }
  });

  it("maps WebFetch domains", () => {
    expect(translateClaudeRule("WebFetch(domain:example.com)", "allow")).toEqual([
      { action: "webfetch", resource: "*example.com*", effect: "allow" },
    ]);
  });

  it("ignores entries without an opencode equivalent", () => {
    expect(translateClaudeRule("mcp__github__create_issue", "allow")).toEqual([]);
  });
});

describe("buildRuleset", () => {
  const claude = { allow: ["Bash(npm test)"], ask: ["Read(./.env)"], deny: ["Bash(rm:*)"] };

  it("orders baseline < allow < ask < deny < isolation", () => {
    const rules = buildRuleset({ mode: "default", claude, isolated: true });
    const tail = rules.slice(modeBaseline("default").length);
    expect(tail.map((r) => r.effect)).toEqual(["allow", "ask", "deny", "deny"]);
    expect(tail.at(-1)).toEqual({ action: "external_directory", resource: "*", effect: "deny" });
  });

  it("bypassPermissions keeps only deny rules on top of allow-all", () => {
    const rules = buildRuleset({ mode: "bypassPermissions", claude, isolated: false });
    expect(rules.map((r) => r.effect)).toEqual(["allow", "deny"]);
  });

  it("asks for every dangerous bash pattern in auto mode", () => {
    const rules = modeBaseline("auto");
    for (const pattern of AUTO_MODE_DANGEROUS_BASH_PATTERNS) {
      expect(rules).toContainEqual({ action: "shell", resource: pattern, effect: "ask" });
    }
    expect(AUTO_MODE_DANGEROUS_BASH_PATTERNS.length).toBeGreaterThan(0);
  });

  it("only asks for bash in auto mode, never for paths outside the project", () => {
    const asks = modeBaseline("auto").filter((r) => r.effect === "ask");
    expect(asks.every((r) => r.action === "shell")).toBe(true);
  });

  it("does not add ask rules in bypassPermissions", () => {
    const rules = buildRuleset({
      mode: "bypassPermissions",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
    });
    expect(rules.some((r) => r.effect === "ask")).toBe(false);
  });

  it("keeps a user Claude allow rule after the auto ask rules", () => {
    const rules = buildRuleset({
      mode: "auto",
      claude: { allow: ["Bash(git push:*)"], ask: [], deny: [] },
      isolated: false,
    });
    const lastAsk = rules.reduce((last, r, i) => (r.effect === "ask" ? i : last), -1);
    const allow = rules.findIndex(
      (r) => r.action === "shell" && r.resource === "git push *" && r.effect === "allow",
    );
    expect(lastAsk).toBeGreaterThanOrEqual(0);
    expect(allow).toBeGreaterThan(lastAsk);
  });

  it("plan mode denies edits and bash", () => {
    const rules = buildRuleset({
      mode: "plan",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
    });
    expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(rules).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
  });

  it("appends disallowed tools as deny rules", () => {
    const rules = buildRuleset({
      mode: "auto",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
      disallowedTools: ["subagent"],
    });
    expect(rules.at(-1)).toEqual({ action: "subagent", resource: "*", effect: "deny" });
  });
});

describe("restrictTo", () => {
  const base = buildRuleset({
    mode: "default",
    claude: { allow: [], ask: [], deny: ["Read(./.env)"] },
    isolated: true,
  });
  const rules = restrictTo(base, ["read", "shell"]);

  /** opencode's evaluation: the last rule matching the permission (or `*`) wins. */
  const effectOf = (action: string, resource = "x") =>
    rules.findLast(
      (r) =>
        (r.action === action || r.action === "*") &&
        (r.resource === "*" || r.resource === resource),
    )?.effect;

  it("denies permissions outside the allowlist, including unknown ones", () => {
    expect(effectOf("edit")).toBe("deny");
    expect(effectOf("some_future_tool")).toBe("deny");
  });

  it("keeps the mode and user rules for allowed permissions", () => {
    expect(effectOf("read")).toBe("allow");
    expect(effectOf("read", ".env")).toBe("deny");
    expect(effectOf("shell")).toBe("ask");
    expect(effectOf("external_directory")).toBe("deny");
  });
});
