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

const MAX_DROP_ANNOTATIONS = 10;

/**
 * OCR models emit ingredient lines with an empty `item` for section headers
 * ("Garnish:"), remarks and split entries (seen in production:
 * "doc.ingredients[6].item must be a non-empty string" failed two real
 * recipes). Rather than failing whole recipes, salvage what can be
 * salvaged (unit or note becomes the item), drop the rest with an
 * annotation recording the lost line.
 */
function sanitizeIngredients(raw: unknown, drops: string[]): unknown {
  if (!Array.isArray(raw)) return []; // missing/invalid -> empty (validateDoc sees a valid list)
  const out: unknown[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      if (typeof entry === "string" && entry.trim() !== "") {
        out.push({ quantity: null, unit: null, item: entry.trim(), note: null });
        continue;
      }
      drops.push(`unreadable ingredient line: ${JSON.stringify(entry)?.slice(0, 100)}`);
      continue;
    }
    const e = entry as Record<string, unknown>;
    const s = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    let quantity = s(e["quantity"]) || null;
    let unit = s(e["unit"]) || null;
    let item = s(e["item"]);
    let note = s(e["note"]) || null;
    if (item === "" && unit !== null) { item = unit; unit = null; }
    if (item === "" && note !== null) { item = note; note = null; }
    if (item === "") {
      if (drops.length < MAX_DROP_ANNOTATIONS) {
        drops.push(`dropped unreadable ingredient line: ${JSON.stringify(e)?.slice(0, 100) ?? "[object]"}`);
      }
      continue;
    }
    out.push({ quantity, unit, item, note });
  }
  return out;
}

/** Coerce/drop the steps array the same way (models emit numbers sometimes). */
function sanitizeSteps(raw: unknown, drops: string[]): unknown {
  if (!Array.isArray(raw)) return []; // missing/invalid -> empty
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim() === "") continue;
    if (typeof entry === "string") { out.push(entry); continue; }
    if (typeof entry === "number") { out.push(String(entry)); continue; }
    if (drops.length < MAX_DROP_ANNOTATIONS) {
      drops.push(`dropped unreadable step: ${JSON.stringify(entry)?.slice(0, 100) ?? "[?]"}`);
    }
  }
  return out;
}

/**
 * Accepts the prompt's output shape (`source_url`, `uncertain`) as well as the
 * stored shape (`sourceUrl`, `annotations`), fills schemaVersion=1 and any
 * missing optional field, then validates. Used right after parsing the reply.
 * Ingredients/steps are sanitized first: unreadable lines become annotations
 * instead of failing the whole recipe.
 */
export function normalizeOcrDoc(raw: unknown): RecipeDoc {
  const r = (raw ?? {}) as RawOcrDoc;
  const obj = (raw ?? {}) as Record<string, unknown>;
  const drops: string[] = [];
  const ingredients = sanitizeIngredients(obj["ingredients"], drops);
  const steps = sanitizeSteps(obj["steps"], drops);
  const priorAnnotations = Array.isArray(r["annotations"])
    ? r["annotations"].map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    : strArray(r["uncertain"] ?? [], "uncertain");
  const normalized: Record<string, unknown> = {
    schemaVersion: 1,
    title: obj["title"],
    servings: obj["servings"],
    sourceUrl: r["sourceUrl"] ?? r["source_url"] ?? null,
    ingredients,
    steps,
    notes: obj["notes"] ?? [],
    annotations: [...priorAnnotations, ...drops.map((d) => ({ target: null, text: d }))],
  };
  return validateDoc(normalized);
}
