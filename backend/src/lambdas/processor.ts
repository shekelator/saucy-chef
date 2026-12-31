/**
 * Async OCR processor: S3 images -> sharp JPEG (max 2000 px) -> Bedrock
 * Converse (model from OCR_MODEL_ID) -> parse ladder -> validate -> DynamoDB
 * update + snapshot. Any failure marks the recipe `failed`; it never blocks
 * or breaks the API path.
 */

import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { TransactWriteCommand, UpdateCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import sharp from "sharp";
import { isUuid } from "../lib/uuid.js";
import { ddb, recipeSk, snapshotSk, tableName, userPk } from "../lib/table.js";
import { requireEnv } from "../lib/env.js";
import { MixedRecipesError, PROMPT, PROMPT_FROM_WEB, parseRecipeDoc } from "../lib/ocr.js";
import { MAX_URL_CHARS, scrapeRecipePage } from "../lib/scrape.js";

const region = process.env.AWS_REGION || "us-east-1";
const s3 = new S3Client({ region, retryMode: "adaptive" });
const bedrock = new BedrockRuntimeClient({ region, retryMode: "adaptive" });

const MAX_IMAGE_EDGE = 2000;
const JPEG_QUALITY = 88;
const MAX_TOKENS = 8000;
const MAX_BEDROCK_ATTEMPTS = 3;

export interface ProcessorEvent {
  userId: string;
  recipeId: string;
  /** Photo import: exactly one of imageKeys / url is set. */
  imageKeys?: string[];
  /** URL import: a validated http(s) recipe-page URL (see create-recipe). */
  url?: string;
}

export const handler = async (event: ProcessorEvent): Promise<void> => {
  const { userId, recipeId } = event;
  const imageKeys = event.imageKeys;
  const url = validateEventUrl(event.url);
  const hasImageKeys =
    Array.isArray(imageKeys) && imageKeys.length > 0 && imageKeys.every((k) => typeof k === "string");
  // Exactly one source: photo events carry imageKeys without url; url imports
  // carry url without imageKeys.
  const hasUrl = url !== undefined;
  if (
    typeof userId !== "string" ||
    !isUuid(recipeId) ||
    (!hasUrl && !hasImageKeys) ||
    (hasUrl && hasImageKeys)
  ) {
    throw new Error("bad processor event");
  }

  let rawText = ""; // kept for the failure log (parse/validation debugging)

  try {
    if (url !== undefined) {
      console.log(JSON.stringify({ msg: "url import start", recipeId, url }));
      const { markdown, finalUrl } = await scrapeRecipePage(url);
      console.log(
        JSON.stringify({ msg: "url scraped", recipeId, finalUrl, chars: markdown.length }),
      );
      const text = await transcribeFromPage(finalUrl, markdown);
      rawText = text;
      const doc = parseRecipeDoc(text);
      console.log(
        JSON.stringify({
          msg: "url parsed",
          recipeId,
          title: doc.title ?? "(no title)",
          ingredients: Array.isArray(doc.ingredients) ? doc.ingredients.length : 0,
          steps: Array.isArray(doc.steps) ? doc.steps.length : 0,
        }),
      );
      // Trust the fetched/direct URL over whatever the model echoed.
      doc.sourceUrl = finalUrl;
      await saveSuccess(userId, recipeId, doc, []);
      console.log(JSON.stringify({ msg: "url import saved", recipeId, status: "ready" }));
    } else {
      const photoKeys = imageKeys as string[];
      console.log(JSON.stringify({ msg: "ocr start", recipeId, images: photoKeys.length }));
      const images = await readAndResizeImages(photoKeys);
      const text = await transcribe(images);
      rawText = text;
      const doc = parseRecipeDoc(text);
      console.log(
        JSON.stringify({
          msg: "ocr parsed",
          recipeId,
          title: doc.title ?? "(no title)",
          ingredients: Array.isArray(doc.ingredients) ? doc.ingredients.length : 0,
          steps: Array.isArray(doc.steps) ? doc.steps.length : 0,
        }),
      );
      await saveSuccess(userId, recipeId, doc, photoKeys);
      console.log(JSON.stringify({ msg: "ocr saved", recipeId, status: "ready" }));
    }
  } catch (err) {
    if ((err as { name?: string }).name === "TransactionCanceledException") {
      // The write's condition failed: the pending item is gone/advanced, so
      // someone else already finished this recipe. Leave their write alone.
      console.warn(`processor: update condition failed for ${recipeId}, skipping`);
      return;
    }
    if (err instanceof MixedRecipesError) {
      console.warn(JSON.stringify({ msg: "mixed recipes", recipeId, detail: err.detail }));
      await markFailed(
        userId,
        recipeId,
        new Error(
          url !== undefined
            ? `That page doesn't look like a single recipe — ${err.detail}. Please check the URL points to one recipe page.`
            : `The photos don't look like pages of one recipe — ${err.detail}. Please re-upload the photos of a single recipe together.`,
        ),
      );
      return;
    }
    if (rawText) {
      // Log the raw reply (truncated) so parse/validation failures can be
      // reproduced offline as text fixtures — backend/scripts/probe-ocr.mjs.
      console.warn(
        JSON.stringify({ msg: "ocr raw reply", recipeId, chars: rawText.length, raw: rawText.slice(0, 800) }),
      );
    }
    console.error(`processor failed for ${recipeId}:`, err);
    await markFailed(userId, recipeId, err);
  }
};

/** url import only — undefined is fine (photo mode); anything else strict. */
function validateEventUrl(url: unknown): string | undefined {
  if (url === undefined) return undefined;
  if (typeof url !== "string" || !/^https?:\/\//.test(url) || url.length > MAX_URL_CHARS) {
    throw new Error("bad processor event");
  }
  return url;
}

async function readAndResizeImages(imageKeys: string[]): Promise<Uint8Array[]> {
  const bucket = requireEnv("BUCKET_NAME");
  return Promise.all(
    imageKeys.map(async (key) => {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = await readBytes((res as { Body?: unknown }).Body);
      return sharp(Buffer.from(bytes), { failOn: "none" })
        .rotate() // EXIF orientation -> upright pixels
        .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: JPEG_QUALITY })
        .toBuffer();
    }),
  );
}

/** Bedrock Converse with bounded retries on transient errors only. */
async function transcribe(images: Uint8Array[]): Promise<string> {
  const content: ContentBlock[] = [
    ...images.map((bytes): ContentBlock => ({ image: { format: "jpeg", source: { bytes } } })),
    { text: PROMPT },
  ];
  return converseWithRetry(content);
}

/** Same call shape as the OCR path, but a text-only message: the web prompt
 * followed by the scraped page (markdown, capped). doc.sourceUrl is set by
 * the processor from the fetched URL itself, not the model's reply. */
async function transcribeFromPage(url: string, markdown: string): Promise<string> {
  const content: ContentBlock[] = [
    {
      text: `${PROMPT_FROM_WEB}\n\nPage URL: ${url}\n\n--- RECIPE PAGE TEXT (scraped markdown) ---\n\n${markdown}`,
    },
  ];
  return converseWithRetry(content);
}

async function converseWithRetry(content: ContentBlock[]): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_BEDROCK_ATTEMPTS; attempt++) {
    try {
      const res = await bedrock.send(
        new ConverseCommand({
          modelId: requireEnv("OCR_MODEL_ID"),
          messages: [{ role: "user", content }],
          inferenceConfig: { maxTokens: MAX_TOKENS },
        }),
      );
      if ((res as { stopReason?: string }).stopReason === "max_tokens") {
        throw new ParseError("reply cut off at maxTokens");
      }
      const blocks =
        (res as { output?: { message?: { content?: Array<{ text?: string }> } } }).output?.message
          ?.content ?? [];
      const text = blocks.map((b) => b.text ?? "").join("");
      if (text === "") throw new Error("empty reply from OCR model");
      console.log(
        JSON.stringify({
          msg: "ocr transcribed",
          model: requireEnv("OCR_MODEL_ID"),
          attempt,
          inputTokens: (res as { usage?: { inputTokens?: number } }).usage?.inputTokens,
          outputTokens: (res as { usage?: { outputTokens?: number } }).usage?.outputTokens,
          replyChars: text.length,
        }),
      );
      return text;
    } catch (err) {
      lastError = err;
      if (err instanceof ParseError || attempt === MAX_BEDROCK_ATTEMPTS || !isTransient(err)) {
        break;
      }
      await sleep(Math.min(500 * 2 ** (attempt - 1), 2000));
    }
  }
  throw new Error(`OCR model call failed after retries: ${describe(lastError)}`);
}

const TRANSIENT_ERRORS = new Set([
  "ThrottlingException",
  "ServiceUnavailableException",
  "InternalServerException",
  "RequestTimeoutException",
  "ModelStreamErrorException",
  "ServiceQuotaExceededException",
]);

function isTransient(err: unknown): boolean {
  const name = (err as { name?: string }).name;
  return typeof name === "string" && TRANSIENT_ERRORS.has(name);
}

/** Success write: conditional update to version 1 + immutable snapshot. */
async function saveSuccess(
  userId: string,
  recipeId: string,
  doc: unknown,
  imageKeys: string[],
): Promise<void> {
  const now = new Date().toISOString();
  const displayName = await assignDisplayName(userId, doc);
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: tableName(),
            Key: { PK: userPk(userId), SK: recipeSk(recipeId) },
            UpdateExpression:
              "SET #v = :one, #st = :ready, #doc = :doc, #name = :name, #ua = :now REMOVE #sm",
            ConditionExpression: "#v = :zero AND #st = :pending",
            ExpressionAttributeNames: {
              "#v": "version",
              "#st": "status",
              "#doc": "doc",
              "#name": "displayName",
              "#ua": "updatedAt",
              "#sm": "statusMessage",
            },
            ExpressionAttributeValues: {
              ":one": 1,
              ":zero": 0,
              ":pending": "pending",
              ":ready": "ready",
              ":doc": doc,
              ":name": displayName,
              ":now": now,
            },
          },
        },
        {
          Put: {
            TableName: tableName(),
            Item: {
              PK: userPk(userId),
              SK: snapshotSk(recipeId, 1),
              version: 1,
              doc,
              imageKeys,
              createdAt: now,
            },
          },
        },
      ],
    }),
  );
}

/**
 * A display name unique among the user's current recipes. Recipes re-uploaded
 * with the same dish keep the printed `doc.title` untouched; the suffix
 * ("Title (2)", "(3)", ...) lands only in `displayName` (manifest/GET return
 * it as `name`). Case- and trim-insensitive match, numeric suffixes preferred.
 */
export async function assignDisplayName(userId: string, doc: unknown): Promise<string> {
  const title = typeof (doc as { title?: unknown })?.title === "string"
    ? (doc as { title: string }).title.trim()
    : "Recipe";
  const names = await existingDisplayNames(userId);
  const key = (s: string) => s.toLowerCase();
  if (!names.has(key(title))) return title;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${title} (${n})`;
    if (!names.has(key(candidate))) {
      console.log(JSON.stringify({ msg: "displayName suffixed", base: title, name: candidate }));
      return candidate;
    }
  }
  return `${title} (${Date.now()})`;
}

async function existingDisplayNames(userId: string): Promise<Set<string>> {
  const names = new Set<string>();
  let exclusiveStartKey: Record<string, unknown> | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
        ExpressionAttributeNames: { "#pk": "PK", "#sk": "SK" },
        ExpressionAttributeValues: { ":pk": userPk(userId), ":prefix": "RECIPE#" },
        ProjectionExpression: "displayName",
        ExclusiveStartKey: exclusiveStartKey,
        Limit: 200,
      }),
    );
    for (const item of res.Items ?? []) {
      const name = item["displayName"];
      if (typeof name === "string" && name !== "") names.add(name.toLowerCase());
    }
    const lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!lastKey) break;
    exclusiveStartKey = lastKey;
  }
  return names;
}

/** Unconditional failure write; errors here are swallowed (best effort). */async function markFailed(userId: string, recipeId: string, cause: unknown): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: userPk(userId), SK: recipeSk(recipeId) },
        UpdateExpression: "SET #st = :failed, #sm = :msg, #ua = :now",
        ExpressionAttributeNames: {
          "#st": "status",
          "#sm": "statusMessage",
          "#ua": "updatedAt",
        },
        ExpressionAttributeValues: {
          ":failed": "failed",
          ":msg": describe(cause).slice(0, 500),
          ":now": new Date().toISOString(),
        },
      }),
    );
  } catch (err) {
    console.error(`could not mark ${recipeId} failed:`, err);
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class ParseError extends Error {}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBytes(body: unknown): Promise<Uint8Array> {
  if (body && typeof (body as { transformToByteArray?: unknown }).transformToByteArray === "function") {
    return (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
  }
  return new Uint8Array(body as Uint8Array);
}
