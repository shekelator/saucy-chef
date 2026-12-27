/**
 * recipe-tools — internal, invoke-only Lambda (never routed on the API).
 * The chat Lambda and (later) the voice proxy call it with
 * `{sub, callId, tool, args}`; `sub` is the Cognito sub they verified from
 * the user's JWT. This file is the ONLY data path a model session has, so
 * the rules live here:
 *
 * - Every tool scopes its lookups by `PK = USER#<sub>` (same invariant as
 *   the public API) and re-checks ownership on recipe ids; a foreign or
 *   missing recipe is a plain not-found.
 * - There are deliberately NO destructive/account-wide tools: delete,
 *   restore and account ops never appear here.
 * - `callId` is the caller's unique per-tool-call id and becomes the
 *   mutation's `mutationId`, so a model retrying the same call is idempotent.
 * - Write tools self-version (they read the current version and retry on a
 *   lost race), because the model does not track doc versions.
 */

import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError } from "../lib/api.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { validateDoc, type RecipeDoc } from "../lib/doc.js";
import { applyRecipePatch, addOps } from "../lib/mutation.js";
import { markMade } from "../lib/made.js";
import { semanticSearch } from "../lib/search.js";
import { loadManifest } from "./manifest.js";
import { isUuid } from "../lib/uuid.js";

const MAX_SUB_CHARS = 128;
const MAX_CALL_ID_CHARS = 64;
const MAX_TOOL_TEXT_CHARS = 2000;
const SEARCH_LIMIT_MAX = 10;
const LIST_CAP = 200;

export const TOOL_NAMES = [
  "search_recipes",
  "list_recipes",
  "get_recipe",
  "add_note",
  "add_annotation",
  "mark_made",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolArgs {
  query?: unknown;
  limit?: unknown;
  recipeId?: unknown;
  text?: unknown;
  target?: unknown;
}

export interface ToolEnvelopeRequest {
  sub: unknown;
  callId: unknown;
  tool: unknown;
  args?: unknown;
}

export interface ToolEnvelopeResponse {
  ok: boolean;
  result?: unknown;
  code?: number;
  message?: string;
}

export class ToolInputError extends Error {}

/**
 * Handles one tool request; exported for the unit tests. Input validation is
 * strict (uuid recipe ids, bounded strings) because the input is ultimately
 * model-generated.
 */
export async function handleTool(req: ToolEnvelopeRequest): Promise<ToolEnvelopeResponse> {
  const started = Date.now();
  const sub = req.sub;
  const callId = req.callId;
  const tool = req.tool;
  if (typeof sub !== "string" || sub === "" || sub.length > MAX_SUB_CHARS || /[\s#]/.test(sub)) {
    return { ok: false, code: 400, message: "invalid sub" };
  }
  if (typeof callId !== "string" || callId === "" || callId.length > MAX_CALL_ID_CHARS) {
    return { ok: false, code: 400, message: "invalid callId" };
  }
  if (typeof tool !== "string" || !(TOOL_NAMES as readonly string[]).includes(tool)) {
    return { ok: false, code: 400, message: `unknown tool (one of ${TOOL_NAMES.join(", ")})` };
  }
  const args = (req.args ?? {}) as ToolArgs;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, code: 400, message: "args must be an object" };
  }

  try {
    const result = await dispatch(sub, tool as ToolName, callId, args);
    console.log(JSON.stringify({ msg: "tool", tool, sub, ok: true, ms: Date.now() - started }));
    return { ok: true, result };
  } catch (err) {
    const code = err instanceof ApiError ? err.status : 500;
    const message = err instanceof ApiError ? err.message : "tool failed";
    if (!(err instanceof ApiError)) {
      console.error(
        JSON.stringify({
          msg: "tool error",
          tool,
          sub,
          ok: false,
          ms: Date.now() - started,
          error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        }),
      );
    }
    return { ok: false, code, message };
  }
}

async function dispatch(sub: string, tool: ToolName, callId: string, args: ToolArgs): Promise<unknown> {
  switch (tool) {
    case "search_recipes": {
      const query = reqStr(args.query, "query", 500);
      const limit = intArg(args.limit, 5, 1, SEARCH_LIMIT_MAX);
      return searchWithFallback(sub, query, limit);
    }
    case "list_recipes": {
      const recipes = await loadManifest(userPk(sub));
      const ready = recipes.filter((r) => r.status === "ready" && !r.deleted).slice(0, LIST_CAP);
      return {
        truncated: recipes.length > LIST_CAP,
        total: recipes.filter((r) => r.status === "ready" && !r.deleted).length,
        recipes: ready.map((r) => ({ recipeId: r.recipeId, name: r.name, lastMade: r.lastMade })),
      };
    }
    case "get_recipe": {
      return getRecipeDoc(sub, reqUuid(args.recipeId));
    }
    case "add_note": {
      const recipeId = reqUuid(args.recipeId);
      const text = reqStr(args.text, "text", MAX_TOOL_TEXT_CHARS);
      return addToListWithRetry(sub, recipeId, callId, "notes", text, undefined);
    }
    case "add_annotation": {
      const recipeId = reqUuid(args.recipeId);
      const text = reqStr(args.text, "text", MAX_TOOL_TEXT_CHARS);
      const target = optTarget(args.target);
      return addToListWithRetry(sub, recipeId, callId, "annotations", text, target ?? null);
    }
    case "mark_made": {
      const result = await markMade(sub, reqUuid(args.recipeId));
      return {
        recipeId: result.recipeId,
        lastMade: result.lastMade,
        alreadyMadeToday: result.alreadyMadeToday,
      };
    }
  }
}

/**
 * Vector search first; keyword fallback over display names when the index is
 * not ready (503) or returned nothing — search never hard-fails while the
 * user still has names to match.
 */
async function searchWithFallback(sub: string, query: string, limit: number) {
  let semantic: Awaited<ReturnType<typeof semanticSearch>> = [];
  let indexReady = true;
  try {
    semantic = await semanticSearch(sub, query, limit);
  } catch (err) {
    if (err instanceof ApiError && err.status === 503) indexReady = false;
    else throw err;
  }
  if (semantic.length > 0 || !indexReady) {
    if (indexReady) return { mode: "semantic", recipes: semantic };
    return { mode: "keyword", recipes: await keywordSearch(sub, query, limit) };
  }
  const keyword = await keywordSearch(sub, query, limit);
  return keyword.length > 0
    ? { mode: "keyword", recipes: keyword }
    : { mode: "semantic", recipes: [] };
}

/** Case-insensitive token match over display names (cheap, no doc reads). */
async function keywordSearch(sub: string, query: string, limit: number) {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length >= 3).slice(0, 8);
  if (tokens.length === 0) return [];
  const manifest = await loadManifest(userPk(sub));
  const matches = manifest
    .filter((r) => r.status === "ready" && !r.deleted && r.name !== null)
    .filter((r) => {
      const name = (r.name as string).toLowerCase();
      return tokens.some((t) => name.includes(t));
    })
    .slice(0, limit);
  return matches.map((r) => ({ recipeId: r.recipeId, name: r.name, score: null }));
}

async function getRecipeDoc(sub: string, recipeId: string) {
  const item = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
    }),
  );
  const it = item.Item as Record<string, unknown> | undefined;
  if (!it || it["status"] !== "ready" || it["deleted"] === true) {
    throw new ApiError(404, "recipe not found");
  }
  const madeDates = Array.isArray(it["madeDates"]) ? (it["madeDates"] as string[]) : [];
  return {
    recipeId,
    name: typeof it["displayName"] === "string" ? it["displayName"] : null,
    version: it["version"],
    lastMade: typeof it["lastMade"] === "string" ? it["lastMade"] : null,
    madeDates,
    doc: validateDoc(it["doc"]) as RecipeDoc,
  };
}

/**
 * Model-facing writes: read the current version, patch, retry on a lost
 * race. `callId` is the mutationId, so a retried tool call is idempotent.
 */
async function addToListWithRetry(
  sub: string,
  recipeId: string,
  callId: string,
  kind: "notes" | "annotations",
  text: string,
  target: string | null | undefined,
) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const current = await ddb.send(
      new GetCommand({
        TableName: tableName(),
        Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
        ProjectionExpression: "#v, #st",
        ExpressionAttributeNames: { "#v": "version", "#st": "status" },
      }),
    );
    const version = current.Item?.["version"];
    const status = current.Item?.["status"];
    if (typeof version !== "number" || version < 1 || status !== "ready") {
      throw new ApiError(404, "recipe not found");
    }
    try {
      const result = await applyRecipePatch({
        sub,
        recipeId,
        expectedVersion: version,
        mutationId: callId,
        ops: addOps(kind, text, target),
      });
      return { recipeId, kind, added: true, version: result.version, retried: result.retried };
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && attempt < 3) continue; // someone edited meanwhile
      throw err;
    }
  }
  throw new ApiError(409, "recipe keeps changing under us; try again");
}

function reqStr(v: unknown, what: string, max: number): string {
  if (typeof v !== "string" || v.trim() === "") throw new ApiError(400, `missing or empty ${what}`);
  if (v.length > max) throw new ApiError(400, `${what} too long (max ${max})`);
  return v;
}

function reqUuid(v: unknown): string {
  if (!isUuid(v)) throw new ApiError(400, "recipeId must be a uuid");
  return v;
}

/** Annotation target per doc schema; undefined = caller didn't ask (null). */
function optTarget(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === "string" && /^(recipe|ingredient:\d+|step:\d+)$/.test(v.trim())) return v.trim();
  throw new ApiError(400, "target must be recipe, ingredient:<n> or step:<n>");
}

function intArg(v: unknown, fallback: number, min: number, max: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new ApiError(400, `limit must be an integer ${min}..${max}`);
  }
  return v;
}

/** Lambda entry: invoked (not routed) by the chat Lambda / voice proxy. */
export const handler = async (event: unknown): Promise<ToolEnvelopeResponse> => {
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    return { ok: false, code: 400, message: "invalid request" };
  }
  return handleTool(event as ToolEnvelopeRequest);
};
