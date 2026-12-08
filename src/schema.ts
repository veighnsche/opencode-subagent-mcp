/**
 * A small structural JSON Schema check for `output_schema` answers: `type`, `enum`, `const`,
 * `required`, `properties`, `additionalProperties: false`, `items`, `anyOf`/`oneOf`. Keywords
 * it does not know pass. Returns the first problem found, or undefined when the value fits.
 */
export function schemaProblem(value: unknown, schema: unknown, path = "$"): string | undefined {
  if (typeof schema !== "object" || schema === null) return undefined;
  const s = schema as Record<string, unknown>;

  for (const key of ["anyOf", "oneOf"] as const) {
    const options = s[key];
    if (Array.isArray(options) && !options.some((o) => !schemaProblem(value, o, path))) {
      return `${path} matches none of the ${key} options`;
    }
  }
  if ("const" in s && JSON.stringify(s.const) !== JSON.stringify(value)) {
    return `${path} must be ${JSON.stringify(s.const)}`;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path} must be one of ${JSON.stringify(s.enum)}`;
  }
  const types = Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type];
  if (types.length && !types.some((t) => hasType(value, String(t)))) {
    return `${path} must be of type ${types.join(" or ")}`;
  }

  if (Array.isArray(value)) {
    if (s.items) {
      for (const [i, item] of value.entries()) {
        const problem = schemaProblem(item, s.items, `${path}[${i}]`);
        if (problem) return problem;
      }
    }
  } else if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const props = (s.properties ?? {}) as Record<string, unknown>;
    for (const key of Array.isArray(s.required) ? s.required : []) {
      if (!(key in obj)) return `${path}.${key} is required`;
    }
    for (const [key, v] of Object.entries(obj)) {
      if (key in props) {
        const problem = schemaProblem(v, props[key], `${path}.${key}`);
        if (problem) return problem;
      } else if (s.additionalProperties === false) {
        return `${path}.${key} is not allowed`;
      }
    }
  }
  return undefined;
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    default:
      return typeof value === type;
  }
}
