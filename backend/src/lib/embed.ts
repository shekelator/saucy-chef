/**
 * Recipe embedding utilities (chat/search step 1, per
 * plans/Recipe app storage implementation plan.md):
 *
 * - `buildIndexText` renders a stored recipe doc into the plain text the
 *   embedding model sees (title, servings, ingredients, steps, notes,
 *   annotations) — same content every consumer indexes/queries.
 * - `embedText` embeds one text with Bedrock Titan v2 (config-swappable model
 *   id via EMBED_MODEL_ID — never hardcode, like OCR_MODEL_ID).
 *
 * The vector index layout lives in the stack (`recipeVectors`: 512 dims,
 * COSINE, HASH key `vecOwner`); the `vecOwner` partition key is NOT a
 * security boundary — every search pins it to the verified Cognito sub.
 */

import { InvokeModelCommand, BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { requireEnv, optionalEnv } from "./env.js";

const region = process.env.AWS_REGION || "us-east-1";
/** Adaptive-retried, single instance per Lambda sandbox. */
export const bedrock = new BedrockRuntimeClient({ region, retryMode: "adaptive" });

export const VECTOR_INDEX_NAME = optionalEnv("VECTOR_INDEX_NAME") ?? "recipeVectors";
export const VECTOR_DIMENSIONS = 512;
/** Hard cap on index text (~Titan v2 token limit is 8192; ~4-6 chars/token). */
export const MAX_INDEX_CHARS = 24_000;

export function embedModelId(): string {
  return requireEnv("EMBED_MODEL_ID");
}

/** Renders the doc into the text the embedding model indexes. */
export function buildIndexText(doc: unknown): string {
  const d = (doc ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof d["title"] === "string" && d["title"].trim() !== "") lines.push(d["title"].trim());
  if (typeof d["servings"] === "string" && d["servings"].trim() !== "") {
    lines.push(`serves ${d["servings"].trim()}`);
  }
  if (Array.isArray(d["ingredients"])) {
    for (const raw of d["ingredients"]) {
      const i = (raw ?? {}) as Record<string, unknown>;
      const parts = [
        typeof i["quantity"] === "string" && i["quantity"].trim() !== "" ? i["quantity"].trim() : "",
        typeof i["unit"] === "string" && i["unit"].trim() !== "" ? i["unit"].trim() : "",
        typeof i["item"] === "string" ? i["item"].trim() : "",
        typeof i["note"] === "string" && i["note"].trim() !== "" ? `(${i["note"].trim()})` : "",
      ].filter(Boolean);
      if (parts.length > 0) lines.push(`- ${parts.join(" ")}`);
    }
  }
  if (Array.isArray(d["steps"])) {
    // Only plain strings are steps (the model may emit objects; skip those).
    let n = 0;
    for (const step of d["steps"]) {
      if (typeof step === "string" && step.trim() !== "") {
        n++;
        lines.push(`${n}. ${step.trim()}`);
      }
    }
  }
  if (Array.isArray(d["notes"])) {
    for (const note of d["notes"]) {
      if (typeof note === "string" && note.trim() !== "") lines.push(`note: ${note.trim()}`);
    }
  }
  if (Array.isArray(d["annotations"])) {
    for (const raw of d["annotations"]) {
      const a = (raw ?? {}) as Record<string, unknown>;
      const target = typeof a["target"] === "string" && a["target"].trim() !== ""
        ? `${a["target"].trim()}: `
        : "";
      if (typeof a["text"] === "string" && a["text"].trim() !== "") {
        lines.push(`annotation: ${target}${a["text"].trim()}`);
      }
    }
  }
  const text = lines.join("\n");
  return text.length > MAX_INDEX_CHARS ? text.slice(0, MAX_INDEX_CHARS) : text;
}

interface TitanEmbedResponse {
  embedding?: unknown;
  inputTextTokenCount?: unknown;
}

interface BedrockInvokeOutput {
  body?: unknown;
}

/** Embeds one text (≤ Titan input limit); returns a 512-float vector. */
export async function embedText(text: string): Promise<number[]> {
  const input = text.length > MAX_INDEX_CHARS ? text.slice(0, MAX_INDEX_CHARS) : text;
  if (input === "") throw new Error("cannot embed empty text");
  const res = await bedrock.send(
    new InvokeModelCommand({
      modelId: embedModelId(),
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify({ inputText: input, dimensions: VECTOR_DIMENSIONS, normalize: true }),
    }),
  );
  let parsed: TitanEmbedResponse;
  try {
    parsed = JSON.parse(Buffer.from((res as BedrockInvokeOutput).body as Uint8Array).toString("utf8"));
  } catch {
    throw new Error("embedding model reply was not JSON");
  }
  const emb = (parsed as TitanEmbedResponse).embedding;
  if (!Array.isArray(emb) || emb.length !== VECTOR_DIMENSIONS || emb.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    throw new Error(`embedding model reply: expected ${VECTOR_DIMENSIONS} finite floats`);
  }
  return emb as number[];
}
