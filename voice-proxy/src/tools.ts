/**
 * Tool bridge (voice step 5): Nova's toolUse events become the SAME internal
 * recipe-tools Lambda invocation the text-chat loop uses. Ownership is the
 * verified Cognito sub only — args can never carry or change it; foreign or
 * wrong-uuid ids produce the usual recipe-tools 404/error envelope.
 */

import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";

export const TOOL_SPECS = [
  {
    name: "search_recipes",
    description:
      "Search the user's recipes by meaning or words. Returns up to `limit` matches (recipeId + name + score).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, e.g. 'quick vegetarian pasta'." },
        limit: { type: "integer", description: "1..10, default 5.", minimum: 1, maximum: 10 },
      },
      required: ["query"],
    },
  },
  {
    name: "list_recipes",
    description: "List the user's recipes (names + recipeId + last-made date).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_recipe",
    description: "Fetch one recipe's full contents by recipeId (from search_recipes/list_recipes).",
    inputSchema: {
      type: "object",
      properties: { recipeId: { type: "string", description: "recipeId exactly as a previous tool returned." } },
      required: ["recipeId"],
    },
  },
  {
    name: "add_note",
    description:
      "Append a free-text note to a recipe (after the user confirms out loud). Returns the new version.",
    inputSchema: {
      type: "object",
      properties: {
        recipeId: { type: "string" },
        text: { type: "string", description: "The note text, max 2000 chars." },
      },
      required: ["recipeId", "text"],
    },
  },
  {
    name: "add_annotation",
    description:
      "Append an annotation tied to a part of a recipe (target 'recipe', 'ingredient:<n>' or 'step:<n>'; after confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        recipeId: { type: "string" },
        text: { type: "string", description: "Max 2000 chars." },
        target: { type: "string", description: "recipe | ingredient:<n> | step:<n>. Omit for whole recipe." },
      },
      required: ["recipeId", "text"],
    },
  },
  {
    name: "mark_made",
    description: "Mark a recipe as cooked today (after the user confirms). Idempotent per day.",
    inputSchema: {
      type: "object",
      properties: { recipeId: { type: "string" } },
      required: ["recipeId"],
    },
  },
] as const;

const lambda = new LambdaClient({ region: process.env.AWS_REGION ?? "us-east-1", retryMode: "adaptive" });

/** Executes one tool through recipe-tools; returns the JSON string Nova expects. */
export async function runTool(
  sub: string,
  toolsLambdaName: string,
  callId: string,
  toolName: string,
  argsJson: string,
): Promise<string> {
  let args: unknown = {};
  try {
    args = JSON.parse(argsJson);
  } catch {
    return JSON.stringify({ ok: false, code: "bad_request", message: "tool arguments were not valid JSON" });
  }
  try {
    const res = await lambda.send(
      new InvokeCommand({
        FunctionName: toolsLambdaName,
        Payload: JSON.stringify({ sub, callId, tool: toolName, args }),
      }),
    );
    const text = new TextDecoder().decode(res.Payload as Uint8Array);
    return text; // the {ok, result} / {ok:false, code, message} envelope
  } catch (err) {
    return JSON.stringify({
      ok: false,
      code: "internal_error",
      message: err instanceof Error ? "tool execution failed" : "tool execution failed",
    });
  }
}

/** recipeId from a successful tool result, to keep the proxy's focus state. */
export function recipeIdFromToolResult(resultJson: string): string | undefined {
  try {
    const parsed = JSON.parse(resultJson) as { result?: unknown };
    const hit = JSON.stringify(parsed.result ?? {}).match(
      /"recipeId":"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"/i,
    );
    return hit?.[1];
  } catch {
    return undefined;
  }
}
