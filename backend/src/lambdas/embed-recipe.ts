/**
 * Stream-triggered embedding (chat/search step 1). Reacts to current-recipe
 * item changes only (SK starts `RECIPE#`; snapshots are `VER#`):
 *
 * - status `ready` + doc present → embed and stamp embedding/embeddedVersion/
 *   embeddingModel/vecOwner on the item (conditional on version unchanged
 *   and status unchanged; a failed condition is not an error).
 * - status `deleted` → REMOVE the embedding fields so soft-deleted recipes
 *   leave the vector index (snapshots never carry embeddings).
 * - `pending`/`failed`/no doc → skip.
 *
 * The update itself re-triggers the stream; `embeddedVersion === version`
 * makes that re-fire a no-op (loop guard). Batch failures are reported per
 * record (reportBatchItemFailures); the event source mapping DLQ + alarm
 * catch persistent failures, and scripts/backfill-embed.mjs re-embeds.
 */

import type { DynamoDBStreamEvent, AttributeValue } from "aws-lambda";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { buildIndexText, embedText, embedModelId, VECTOR_DIMENSIONS } from "../lib/embed.js";

export interface HandlerResult {
  batchItemFailures: { itemIdentifier: string }[];
}

/** Raw event records can arrive attribute-value-typed or unmarshalled; accept both. */
function plain(v: AttributeValue | unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  const r = v as Record<string, unknown>;
  if (typeof r["S"] === "string") return r["S"];
  if (typeof r["N"] === "string") return Number(r["N"]);
  if (typeof r["BOOL"] === "boolean") return r["BOOL"];
  if (r["NULL"] !== undefined) return null;
  if (typeof r["M"] === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(r["M"] as Record<string, unknown>)) out[k] = plain(x);
    return out;
  }
  if (Array.isArray(r["L"])) return r["L"].map(plain);
  return v; // already unmarshalled (plain string/number/object/list)
}

function plainMap(image: Record<string, AttributeValue> | undefined): Record<string, unknown> | undefined {
  if (!image) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(image)) out[k] = plain(v);
  return out;
}

interface RecordAction {
  kind: "embed" | "clear" | "skip";
  sub: string;
  recipeId: string;
  version?: number;
  doc?: unknown;
}

interface EventRecord {
  eventName?: "INSERT" | "MODIFY" | "REMOVE" | undefined;
  dynamodb?:
    | {
        NewImage?: Record<string, AttributeValue> | undefined;
        SequenceNumber?: string | undefined;
      }
    | undefined;
}

function actionFor(rec: EventRecord): RecordAction | null {
  const image = plainMap(rec.dynamodb?.NewImage);
  if (!image) return null; // REMOVE of a snapshot / gone entirely
  const sk = typeof image["SK"] === "string" ? image["SK"] : undefined;
  const pk = typeof image["PK"] === "string" ? image["PK"] : undefined;
  if (!sk?.startsWith("RECIPE#") || typeof pk !== "string") return null; // snapshots never embed
  const recipeId = sk.slice("RECIPE#".length);
  if (recipeId === "") return null;
  // `USER#<sub>`; a foreign-shaped PK can't happen via our writers, but never
  // trust it blind: sub must be exactly the attribute value after USER#.
  if (!pk.startsWith("USER#") || pk.length <= 5) return null;
  const sub = pk.slice(5);
  const status = typeof image["status"] === "string" ? image["status"] : "";
  if (status === "deleted") return { kind: "clear", sub, recipeId };
  const version = typeof image["version"] === "number" ? image["version"] : NaN;
  const embeddedVersion = typeof image["embeddedVersion"] === "number" ? image["embeddedVersion"] : undefined;
  if (status !== "ready" || image["doc"] === undefined || image["doc"] === null) return null;
  if (!Number.isInteger(version) || version <= 0) return null;
  if (embeddedVersion === version) return null; // loop guard: our own update echoed back
  return { kind: "embed", sub, recipeId, version, doc: image["doc"] };
}

export const handler = async (event: DynamoDBStreamEvent): Promise<HandlerResult> => {
  const records = event.Records ?? [];
  const failures: { itemIdentifier: string }[] = [];
  const modelId = embedModelId(); // fail fast (and log) if misconfigured
  for (const rec of records) {
    const ident = rec.dynamodb?.SequenceNumber ?? `${rec.eventID ?? "unknown"}`;
    try {
      const action = actionFor(rec);
      if (!action || action.kind === "skip") continue;
      if (action.kind === "clear") {
        await clearEmbedding(action.sub, action.recipeId);
        continue;
      }
      await embed(action.sub, action.recipeId, action.version as number, action.doc as unknown, modelId);
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: "embed record failed",
          ...(rec.dynamodb?.SequenceNumber ? { seq: rec.dynamodb.SequenceNumber } : {}),
          error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        }),
      );
      failures.push({ itemIdentifier: ident });
    }
  }
  if (records.length > 0) {
    console.log(JSON.stringify({ msg: "embed batch", records: records.length, failures: failures.length }));
  }
  return { batchItemFailures: failures };
};

async function embed(sub: string, recipeId: string, version: number, doc: unknown, modelId: string): Promise<void> {
  const text = buildIndexText(doc);
  const embedding = await embedText(text);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
        UpdateExpression:
          "SET #e = :emb, #ev = :ver, #em = :model, #vo = :vo, #dim = :dims",
        ConditionExpression: "#v = :ver AND #st = :ready",
        ExpressionAttributeNames: {
          "#e": "embedding",
          "#ev": "embeddedVersion",
          "#em": "embeddingModel",
          "#vo": "vecOwner",
          "#dim": "vectorDimensions",
          "#v": "version",
          "#st": "status",
        },
        ExpressionAttributeValues: {
          ":emb": embedding,
          ":ver": version,
          ":model": modelId,
          ":vo": sub,
          ":dims": VECTOR_DIMENSIONS,
          ":ready": "ready",
        },
      }),
    );
    console.log(JSON.stringify({ msg: "embedded", recipeId, version, chars: text.length }));
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      // The recipe moved on before the embedding landed; the stream will
      // fire for that change too. Not an error.
      console.warn(JSON.stringify({ msg: "embed condition failed", recipeId, version }));
      return;
    }
    throw err;
  }
}

async function clearEmbedding(sub: string, recipeId: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName(),
      Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
      UpdateExpression: "REMOVE #e, #ev, #em, #vo, #dim",
      ExpressionAttributeNames: {
        "#e": "embedding",
        "#ev": "embeddedVersion",
        "#em": "embeddingModel",
        "#vo": "vecOwner",
        "#dim": "vectorDimensions",
      },
    }),
  );
  console.log(JSON.stringify({ msg: "embedding cleared", recipeId }));
}
