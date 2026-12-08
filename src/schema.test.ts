import { describe, expect, it } from "vitest";
import { schemaProblem } from "./schema.js";

const answer = {
  type: "object",
  properties: { answer: { type: "number" }, tags: { type: "array", items: { type: "string" } } },
  required: ["answer"],
  additionalProperties: false,
};

describe("schemaProblem", () => {
  it("accepts a value that fits", () => {
    expect(schemaProblem({ answer: 5, tags: ["a"] }, answer)).toBeUndefined();
  });

  it("rejects the wrong top-level type", () => {
    expect(schemaProblem(5, answer)).toBe("$ must be of type object");
  });

  it("rejects missing required keys, extra keys and bad nested values", () => {
    expect(schemaProblem({}, answer)).toBe("$.answer is required");
    expect(schemaProblem({ answer: 1, extra: true }, answer)).toBe("$.extra is not allowed");
    expect(schemaProblem({ answer: 1, tags: [1] }, answer)).toBe(
      "$.tags[0] must be of type string",
    );
  });

  it("handles enum, integer and anyOf", () => {
    expect(schemaProblem("b", { enum: ["a"] })).toBe('$ must be one of ["a"]');
    expect(schemaProblem(1.5, { type: "integer" })).toBe("$ must be of type integer");
    expect(schemaProblem(null, { anyOf: [{ type: "string" }, { type: "null" }] })).toBeUndefined();
  });
});
