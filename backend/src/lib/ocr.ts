/**
 * Transcription prompt + reply parsing ladder, ported from the Python
 * recipe-ocr harness (`recipe_ocr.py`) so cloud behavior matches the
 * comparison results. Prompt is verbatim; quantities stay as printed strings.
 */

import { jsonrepair } from "jsonrepair";
import { normalizeOcrDoc, type RecipeDoc } from "./doc.js";

export const PROMPT = `These images are photographs of the pages of ONE recipe. They may arrive in a
wrong or shuffled order: work out the correct page order yourself (title ->
servings -> ingredients -> steps -> notes flow), and transcribe the recipe as
JSON only, with pages combined in that order:
{"title": str, "servings": str|null, "source_url": str|null,
 "ingredients": [{"quantity": str|null, "unit": str|null, "item": str, "note": str|null}],
 "steps": [str], "notes": [str], "uncertain": [str]}
Rules:
- If the images clearly do NOT belong to one recipe (different dishes,
  unrelated headings or layouts), reply with JSON only:
  {"mixed_recipes": true, "detail": str}
  and nothing else. Do not guess: only when it is clearly more than one recipe.
- Otherwise output exactly one JSON object. Copy quantities exactly as printed
  (keep fractions); do not convert, invent or complete anything that is not
  visible; if pages are missing, leave those fields empty; list anything you
  could not read clearly in "uncertain". "quantity" and "unit" are the first
  measure on the line; alternative measures and remarks go in "note".`;

/**
 * Text-only variant of the transcription prompt for the URL-import flow: the
 * page content arrives as scraped markdown (Firecrawl main content). Same
 * output schema as PROMPT (same parse ladder + normalize/validate apply) so
 * both import paths produce identical docs. The model copies what the page
 * says instead of what the photos show.
 */
export const PROMPT_FROM_WEB = `This text is one recipe page, scraped from a recipe website as markdown.
Transcribe the recipe as JSON only, in this exact schema:
{"title": str, "servings": str|null, "source_url": str|null,
 "ingredients": [{"quantity": str|null, "unit": str|null, "item": str, "note": str|null}],
 "steps": [str], "notes": [str], "uncertain": [str]}
Rules:
- If the text clearly contains more than one recipe, or is not a recipe at
  all, reply with JSON only: {"mixed_recipes": true, "detail": str}
  and nothing else. Do not guess: only when it is clearly not one recipe.
- Otherwise output exactly one JSON object. Copy quantities, units and step
  texts exactly as the page prints them (keep fractions); do not convert,
  invent or complete anything the page does not say; use null or [] for any
  missing field; list anything ambiguous or possibly-wrong in "uncertain".
  "quantity" and "unit" are the first measure on the line; alternative
  measures and remarks go in "note". Keep the steps in the page's order.
- The page may carry navigation, reviews, ads or other dishes around the
  recipe — ignore everything outside the recipe itself.
- "source_url" may be null.`;

/** The images are from more than one recipe — recipe must fail, not transcribe. */
export class MixedRecipesError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super("the photos do not look like pages of one recipe");
    this.name = "MixedRecipesError";
    this.detail = detail;
  }
}

export class ParseError extends Error {}

const isObjectRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length > 0;

/**
 * Ladder (contract step 3):
 *   brace slice -> JSON.parse
 *   -> same slice with raw control characters inside strings removed
 *   -> jsonrepair over the whole reply
 *   -> parse each complete `{...}` in the reply, preferring recipe-like
 *      objects and the last one (the model's "Final:" answer)
 *   -> ParseError
 */
export function parseRecipeJson(text: string): Record<string, unknown> {
  const slice = braceSlice(text);
  if (slice !== null) {
    for (const candidate of [strictParse(slice), lenientParse(slice)]) {
      if (isObjectRecord(candidate)) return candidate;
    }
  }

  const repaired = repairParse(text);
  if (isObjectRecord(repaired)) return repaired;

  const best = bestBraceCandidate(text);
  if (best !== null) return best;

  throw new ParseError("no JSON in reply");
}

function braceSlice(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return text.slice(start, end + 1);
}

function strictParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** JSON.parse after stripping unescaped control characters inside strings.
 *  Raw line breaks become a space so words do not merge; other C0 controls
 *  are dropped (matches Python's `json.loads(..., strict=False)` tolerance). */
function lenientParse(s: string): unknown {
  try {
    return JSON.parse(stripControlsInStrings(s));
  } catch {
    return undefined;
  }
}

export function stripControlsInStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
      } else if (ch === "\\") {
        escaped = true;
        out += ch;
      } else if (ch === '"') {
        inString = false;
        out += ch;
      } else if (code < 0x20) {
        if (ch === "\n" || ch === "\r") out += " ";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

function repairParse(s: string): unknown {
  try {
    return JSON.parse(jsonrepair(s));
  } catch {
    return undefined;
  }
}

/**
 * Fallback for replies with several JSON-ish fragments where the real object
 * is not the first one (whole-text jsonrepair only sees the leading garbage
 * and gives up). Parses every balanced `{...}` and prefers the last
 * recipe-like object; a plain object wins otherwise.
 */
function bestBraceCandidate(text: string): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
    // Unbalanced braces (missing quotes scramble the scan) -> try the tail.
    const end = balancedObjectEnd(text, i);
    const candidate = end === null ? text.slice(i) : text.slice(i, end + 1);
    for (const parsed of [strictParse(candidate), lenientParse(candidate), repairParse(candidate)]) {
      if (!isObjectRecord(parsed)) continue;
      const next = parsed;
      if (best === null || isRecipeLike(next) || !isRecipeLike(best)) best = next;
      break;
    }
  }
  return best;
}

function isRecipeLike(obj: Record<string, unknown>): boolean {
  return (
    typeof obj["title"] === "string" &&
    (obj["title"] as string).trim() !== "" &&
    (Array.isArray(obj["ingredients"]) || Array.isArray(obj["steps"]))
  );
}

/** Index of the `}` closing the object that starts at `start`, or null. */
export function balancedObjectEnd(text: string, start: number): number | null {
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return null;
}

/** Parse a model reply into a validated contract doc (schemaVersion 1). */
export function parseRecipeDoc(text: string): RecipeDoc {
  const parsed = parseRecipeJson(text);
  if (parsed["mixed_recipes"] === true) {
    const detail = parsed["detail"];
    throw new MixedRecipesError(typeof detail === "string" && detail ? detail : "unspecified");
  }
  return normalizeOcrDoc(parsed);
}
