/**
 * POST /chat — one stateless chat turn for the SPA's text chat screen
 * (voice goes through the same tool surface via the voice proxy, step 5).
 *
 * Input `{messages: [{role, content}...]}`; the client owns the transcript
 * (nothing chat-shaped is persisted server-side in phase 1 — see contract).
 * The loop is bounded (≤3 model roundtrips, ≤5 tool calls/turn) to stay well
 * inside the HTTP API's 29 s integration limit; the assistant never touches
 * DynamoDB — every data access goes through the recipe-tools Lambda with the
 * verified Cognito sub (this Lambda has NO table IAM permissions).
 *
 * Privacy: user message text is never logged; only counts/usage are.
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ApiError, api, getSub, parseBody } from "../lib/api.js";
import { runChatTurn, type ChatTurnRequest } from "../lib/chat-loop.js";
import { requireEnv } from "../lib/env.js";

const MAX_MESSAGES = 40;
const MAX_CONTENT_CHARS = 4000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const toolsLambdaName = requireEnv("TOOLS_FUNCTION_NAME");
  const body = parseBody(event) as Record<string, unknown>;

  const messages = parseHistory(body["messages"]);
  // Echoed back from the previous turn's response (hint to the model only;
  // recipe-tools re-derives ownership from the verified sub regardless).
  const currentRecipeId = parseCurrentRecipeId(body["currentRecipeId"]);

  const started = Date.now();
  const result = await runChatTurn(
    currentRecipeId === undefined ? { messages } : { messages, currentRecipeId },
    sub,
    toolsLambdaName,
  );
  if (result.stoppedEarly && result.reply === "") {
    console.warn(JSON.stringify({ msg: "chat round budget exhausted", sub }));
  }
  console.log(
    JSON.stringify({
      msg: "chat turn",
      sub,
      rounds: result.rounds,
      tools: result.toolCalls.length,
      stoppedEarly: result.stoppedEarly,
      focus: result.recipeId ?? "none",
      ms: Date.now() - started,
    }),
  );
  return {
    status: 200,
    body: {
      reply: result.reply,
      stoppedEarly: result.stoppedEarly,
      ...(result.recipeId !== undefined ? { currentRecipeId: result.recipeId } : {}),
    },
  };
});

function parseCurrentRecipeId(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "string" || !UUID_RE.test(input)) {
    throw new ApiError(400, "currentRecipeId must be a recipe id (uuid v4) if present");
  }
  return input;
}

function parseHistory(input: unknown): HistoryMessage[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ApiError(400, "messages must be a non-empty array");
  }
  if (input.length > MAX_MESSAGES) {
    throw new ApiError(400, `too many messages (max ${MAX_MESSAGES})`);
  }
  const seen: HistoryMessage[] = [];
  for (const [i, raw] of input.entries()) {
    const where = `messages[${i}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ApiError(400, `${where} must be an object`);
    }
    const r = raw as Record<string, unknown>;
    const role = r["role"];
    if (role !== "user" && role !== "assistant") {
      throw new ApiError(400, `${where}.role must be user or assistant`);
    }
    const content = r["content"];
    if (typeof content !== "string") throw new ApiError(400, `${where}.content must be a string`);
    if (content.length > MAX_CONTENT_CHARS) {
      throw new ApiError(400, `${where}.content too long (max ${MAX_CONTENT_CHARS})`);
    }
    seen.push({ role, content });
  }
  // The live user turn must ask the assistant something; an assistant
  // trailing message is tolerated (the model answers from its side) but the
  // first message always has to be from the user.
  if (seen[0]?.role !== "user") {
    throw new ApiError(400, "the first message must be from the user");
  }
  if (seen.at(-1)?.role !== "user") {
    throw new ApiError(400, "the last message must be from the user");
  }
  return seen;
}

// ChatTurnRequest is re-exported for the SPA type contract documentation.
export type { ChatTurnRequest };
