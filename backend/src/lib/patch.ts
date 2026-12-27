/**
 * Structured patch operations on a stored recipe doc (chat step 2): the
 * model/clients never rewrite the whole doc — they request narrow ops that
 * the server applies and re-validates with `validateDoc` (doc.ts).
 *
 * Phase 1 scope: `notes` and `annotations` only. Ingredient/step patches are
 * deliberately deferred; op validation refuses anything else so the write
 * path cannot be widened accidentally.
 */

import type { Annotation, RecipeDoc } from "./doc.js";

export const MAX_OPS = 20;
export const MAX_TEXT_CHARS = 2000;
/** Annotation targets per the storage plan: recipe | ingredient:<n> | step:<n>. */
const TARGET_PATTERN = /^(recipe|ingredient:\d+|step:\d+)$/;

export class PatchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PatchOp {
  op: "add" | "edit" | "remove";
  kind: "notes" | "annotations";
  /** 0-based index into the target list (required for edit/remove). */
  index?: number | undefined;
  /** Annotation target (add/edit on annotations; null = whole recipe). */
  target?: string | null | undefined;
  /** Note text or annotation text (add: required; edit: optional replacement). */
  text?: string | undefined;
}

/** Validates the request shape (not the values' effect on the doc). */
export function parsePatchOps(input: unknown): PatchOp[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new PatchError(400, "ops must be a non-empty array");
  }
  if (input.length > MAX_OPS) throw new PatchError(400, `too many ops (max ${MAX_OPS})`);
  const out: PatchOp[] = [];
  for (const [i, raw] of input.entries()) {
    const where = `ops[${i}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PatchError(400, `${where} must be an object`);
    }
    const r = raw as Record<string, unknown>;
    const op = r["op"];
    const kind = r["kind"];
    if (op !== "add" && op !== "edit" && op !== "remove") {
      throw new PatchError(400, `${where}.op must be add|edit|remove`);
    }
    if (kind !== "notes" && kind !== "annotations") {
      throw new PatchError(400, `${where}.kind must be notes|annotations`);
    }
    let index: number | undefined;
    if (op !== "add") {
      if (typeof r["index"] !== "number" || !Number.isInteger(r["index"]) || r["index"] < 0) {
        throw new PatchError(400, `${where}.index must be a non-negative integer for ${op}`);
      }
      index = r["index"];
    }
    let text: string | undefined;
    const rawText = r["text"];
    if (rawText !== undefined) {
      if (typeof rawText !== "string") throw new PatchError(400, `${where}.text must be a string`);
      if (rawText.trim() === "") throw new PatchError(400, `${where}.text must not be empty`);
      if (rawText.length > MAX_TEXT_CHARS) {
        throw new PatchError(400, `${where}.text too long (max ${MAX_TEXT_CHARS})`);
      }
      text = rawText;
    }
    if (op === "add" && text === undefined) {
      throw new PatchError(400, `${where}.text is required for add`);
    }
    let target: string | null | undefined;
    const rawTarget = r["target"];
    if (rawTarget !== undefined) {
      if (rawTarget === null) target = null;
      else if (typeof rawTarget === "string") {
        const t = rawTarget.trim();
        if (!TARGET_PATTERN.test(t)) {
          throw new PatchError(400, `${where}.target must be recipe, ingredient:<n> or step:<n>`);
        }
        target = t;
      } else {
        throw new PatchError(400, `${where}.target must be a string or null`);
      }
    }
    out.push({ op, kind, index, target, text });
  }
  return out;
}

/**
 * Deep-clones the doc and applies the ops sequentially (each op sees the
 * effect of the previous one, so indexes within one request are relative to
 * the list as it grows). Out-of-range indexes mean the request was written
 * against a stale doc → 409.
 */
export function applyPatchOps(doc: RecipeDoc, ops: PatchOp[]): RecipeDoc {
  const clone: RecipeDoc = JSON.parse(JSON.stringify(doc)) as RecipeDoc;
  for (const [i, op] of ops.entries()) {
    const where = `ops[${i}]`;
    if (op.kind === "notes") {
      const notes = clone.notes;
      if (op.op === "add") {
        notes.push(op.text as string);
        continue;
      }
      const at = op.index as number;
      if (at >= notes.length) {
        throw new PatchError(
          409,
          `${where}.index ${at} out of range (the list has ${notes.length} entries)` +
            " — the recipe changed since you read it",
        );
      }
      if (op.op === "remove") notes.splice(at, 1);
      else if (op.text !== undefined) notes[at] = op.text;
    } else {
      const annotations = clone.annotations;
      if (op.op === "add") {
        annotations.push({ target: op.target ?? null, text: op.text as string });
        continue;
      }
      const at = op.index as number;
      if (at >= annotations.length) {
        throw new PatchError(
          409,
          `${where}.index ${at} out of range (the list has ${annotations.length} entries)` +
            " — the recipe changed since you read it",
        );
      }
      if (op.op === "remove") annotations.splice(at, 1);
      else {
        const entry = annotations[at];
        if (!entry) throw new PatchError(409, `${where}: no annotation at index ${at}`);
        if (op.target !== undefined) entry.target = op.target;
        if (op.text !== undefined) entry.text = op.text;
      }
    }
  }
  return clone;
}
