/**
 * Recipe doc schema (contract v1) plus normalization of raw OCR output.
 *
 * The transcription prompt (recipe_ocr.py, verbatim) emits `source_url` and an
 * `uncertain: [str]` list; the contract doc uses `sourceUrl` and
 * `annotations[{target, text}]`. `normalizeOcrDoc` maps between them, then
 * `validateDoc` enforces the strict stored shape (unknown keys rejected,
 * quantities kept exactly as printed strings).
 */

import { optionalEnv } from "./env.js";

export interface Ingredient {
  quantity: string | null;
  unit: string | null;
  item: string;
  note: string | null;
}

export interface Annotation {
  target: string | null;
  text: string;
}

export interface RecipeDoc {
  schemaVersion: 1;
  title: string;
  servings: string | null;
  sourceUrl: string | null;
  ingredients: Ingredient[];
  steps: string[];
  notes: string[];
  annotations: Annotation[];
}

export const DEFAULT_MAX_DOC_BYTES = 100 * 1024;

export function maxDocBytes(): number {
  const raw = optionalEnv("MAX_DOC_BYTES");
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_DOC_BYTES;
}

export class DocError extends Error {}

const fail = (msg: string): never => {
  throw new DocError(msg);
};

function optStr(v: unknown, what: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  return fail(`${what} must be a string or null`);
}

function reqStr(v: unknown, what: string): string {
  if (typeof v === "string" && v.trim() !== "") return v;
  return fail(`${what} must be a non-empty string`);
}

function strArray(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) return fail(`${what} must be an array of strings`);
  return v.map((x, i) =>
    typeof x === "string" ? x : fail(`${what}[${i}] must be a string`),
  );
}

/** Validates (and returns) an already-normalized doc; throws DocError. */
export function validateDoc(input: unknown): RecipeDoc {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("doc must be an object");
  }
  const raw = input as Record<string, unknown>;
  if (raw["schemaVersion"] !== 1) fail("doc.schemaVersion must be 1");
  const requiredKeys = [
    "title",
    "servings",
    "sourceUrl",
    "ingredients",
    "steps",
    "notes",
    "annotations",
  ] as const;
  const missing = requiredKeys.filter((k) => !(k in raw));
  if (missing.length > 0) fail(`doc is missing fields: ${missing.join(", ")}`);

  const doc: RecipeDoc = {
    schemaVersion: 1,
    title: reqStr(raw["title"], "doc.title"),
    servings: optStr(raw["servings"], "doc.servings"),
    sourceUrl: optStr(raw["sourceUrl"], "doc.sourceUrl"),
    ingredients: ingredientList(raw["ingredients"]),
    steps: strArray(raw["steps"], "doc.steps"),
    notes: strArray(raw["notes"], "doc.notes"),
    annotations: annotationList(raw["annotations"]),
  };

  const unknown = Object.keys(raw).filter(
    (k) => !(k in doc) && !["mutationId", "createdAt"].includes(k),
  );
  if (unknown.length > 0) fail(`doc has unknown fields: ${unknown.join(", ")}`);

  const bytes = Buffer.byteLength(JSON.stringify(doc), "utf8");
  if (bytes > maxDocBytes()) fail(`doc too large (${bytes} bytes)`);

  return doc;
}

function ingredientList(v: unknown): Ingredient[] {
  if (!Array.isArray(v)) return fail("doc.ingredients must be an array");
  return v.map((entry, i) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`doc.ingredients[${i}] must be an object`);
    }
    const r = entry as Record<string, unknown>;
    const ing: Ingredient = {
      quantity: optStr(r["quantity"], `doc.ingredients[${i}].quantity`),
      unit: optStr(r["unit"], `doc.ingredients[${i}].unit`),
      item: reqStr(r["item"], `doc.ingredients[${i}].item`),
      note: optStr(r["note"], `doc.ingredients[${i}].note`),
    };
    const unknown = Object.keys(r).filter((k) => !(k in ing));
    if (unknown.length > 0) {
      fail(`doc.ingredients[${i}] has unknown fields: ${unknown.join(", ")}`);
    }
    return ing;
  });
}

function annotationList(v: unknown): Annotation[] {
  if (!Array.isArray(v)) return fail("doc.annotations must be an array");
  return v.map((entry, i) => {
    if (typeof entry === "string") {
      return { target: null, text: entry }; // the prompt's "uncertain" strings
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`doc.annotations[${i}] must be an object`);
    }
    const r = entry as Record<string, unknown>;
    const ann: Annotation = {
      target: optStr(r["target"], `doc.annotations[${i}].target`),
      text: reqStr(r["text"], `doc.annotations[${i}].text`),
    };
    const unknown = Object.keys(r).filter((k) => !(k in ann));
    if (unknown.length > 0) {
      fail(`doc.annotations[${i}] has unknown fields: ${unknown.join(", ")}`);
    }
    return ann;
  });
}

interface RawOcrDoc {
  sourceUrl?: unknown;
  source_url?: unknown;
  uncertain?: unknown;
  annotations?: unknown;
}

/**
 * Accepts the prompt's output shape (`source_url`, `uncertain`) as well as the
 * stored shape (`sourceUrl`, `annotations`), fills schemaVersion=1 and any
 * missing optional field, then validates. Used right after parsing the reply.
 */
export function normalizeOcrDoc(raw: unknown): RecipeDoc {
  const r = (raw ?? {}) as RawOcrDoc;
  const normalized: Record<string, unknown> = {
    schemaVersion: 1,
    title: (raw as Record<string, unknown>)["title"],
    servings: (raw as Record<string, unknown>)["servings"],
    sourceUrl: r["sourceUrl"] ?? r["source_url"] ?? null,
    ingredients: (raw as Record<string, unknown>)["ingredients"] ?? [],
    steps: (raw as Record<string, unknown>)["steps"] ?? [],
    notes: (raw as Record<string, unknown>)["notes"] ?? [],
    annotations: Array.isArray(r["annotations"])
      ? r["annotations"]
      : strArray(r["uncertain"] ?? [], "uncertain"),
  };
  return validateDoc(normalized);
}
