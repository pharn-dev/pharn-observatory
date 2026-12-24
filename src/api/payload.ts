import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { ErrorsPayload } from "../domain/production-errors/payload.js";
// Phargus's own schema, byte for byte: change it there first. It is closed at every level and gives each string a
// pattern, so a body with a message, a URL or an email address is refused before anything of it is stored.
import schema from "./production-errors.v1.json" with { type: "json" };

/** How far the clock of a sender may be ahead. */
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const validate = new Ajv2020({ strict: true }).compile<ErrorsPayload>(schema);

export type PayloadProblem =
  | "unknown_field"
  | "missing_field"
  | "wrong_type"
  | "too_long"
  | "pattern_mismatch"
  | "too_many_items"
  | "out_of_range"
  | "invalid_value"
  | "before_first_seen"
  | "in_the_future";

interface Invalid {
  readonly ok: false;
  /** A JSON pointer made of positions and of names in the schema, so that a refusal repeats no text of the body. */
  readonly field: string;
  readonly problem: PayloadProblem;
}

export type PayloadCheck = { readonly ok: true; readonly payload: ErrorsPayload } | Invalid;

const PROBLEMS = new Map<string, PayloadProblem>([
  ["type", "wrong_type"],
  ["maxLength", "too_long"],
  ["pattern", "pattern_mismatch"],
  ["maxItems", "too_many_items"],
  ["minItems", "too_many_items"],
  ["minimum", "out_of_range"],
  ["maximum", "out_of_range"],
]);

function valueAt(document: unknown, pointer: string): unknown {
  let current = document;
  for (const name of pointer.split("/").slice(1)) current = (current as Record<string, unknown> | undefined)?.[name];
  return current;
}

/**
 * A frame is one of two shapes, and the validator reports the first error of each. The one that says what is wrong is
 * of the shape that the frame's own `inApp` picks.
 */
function relevantError(errors: readonly ErrorObject[], document: unknown): ErrorObject | undefined {
  return (
    errors.find(({ schemaPath, instancePath }) => {
      const shape = /\/oneOf\/(\d)\//.exec(schemaPath)?.[1];
      if (shape === undefined) return true;
      const frame = /^\/groups\/\d+\/frames\/\d+/.exec(instancePath)?.[0] ?? "";
      const inApp = (valueAt(document, frame) as { inApp?: unknown } | null)?.inApp;
      return shape === (inApp === false ? "1" : "0");
    }) ?? errors[0]
  );
}

function describe({ instancePath, keyword, params }: ErrorObject): Invalid {
  if (keyword === "additionalProperties") {
    // The one name that comes from the body: repeated only when it is a plain identifier.
    const name = String((params as { additionalProperty: unknown }).additionalProperty);
    const shown = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "*";
    return { ok: false, field: `${instancePath}/${shown}`, problem: "unknown_field" };
  }
  if (keyword === "required") {
    const { missingProperty } = params as { missingProperty: string };
    return { ok: false, field: `${instancePath}/${missingProperty}`, problem: "missing_field" };
  }
  return { ok: false, field: instancePath || "/", problem: PROBLEMS.get(keyword) ?? "invalid_value" };
}

/** Checks a body against the schema, then the two rules about time that a schema cannot state. */
export function checkPayload(document: unknown, now: number): PayloadCheck {
  if (!validate(document)) {
    const error = relevantError(validate.errors ?? [], document);
    return error ? describe(error) : { ok: false, field: "/", problem: "invalid_value" };
  }
  for (const [index, { firstSeen, lastSeen }] of document.groups.entries()) {
    const field = `/groups/${String(index)}/lastSeen`;
    if (lastSeen < firstSeen) return { ok: false, field, problem: "before_first_seen" };
    if (lastSeen > now + MAX_CLOCK_SKEW_MS) return { ok: false, field, problem: "in_the_future" };
  }
  return { ok: true, payload: document };
}
