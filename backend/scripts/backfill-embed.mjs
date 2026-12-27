#!/usr/bin/env node
/**
 * One-off / recovery backfill: embed every ready current recipe that is not
 * embedded yet (or whose embeddedVersion lags its version). Idempotent:
 * rows whose embeddedVersion already equals version are skipped. Run from
 * backend/ after `npm run build`:
 *
 *   TABLE_NAME=<name> EMBED_MODEL_ID=amazon.titan-embed-text-v2:0 \
 *     node scripts/backfill-embed.mjs [--dry]
 */
import { UpdateCommand, ScanCommand, BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, userPk, recipeIdFromSk } from "../dist/lib/table.js";
import { buildIndexText, embedText } from "../dist/lib/embed.js";

const TABLE = process.env.TABLE_NAME;
if (!TABLE) {
  console.error("set TABLE_NAME (the vector index must already be created in this table)");
  process.exit(1);
}
if (!process.env.EMBED_MODEL_ID) {
  console.error("set EMBED_MODEL_ID (e.g. amazon.titan-embed-text-v2:0)");
  process.exit(1);
}
const dry = process.argv.includes("--dry");

// Every current recipe item of every user (Scan filtered on the SK prefix;
// no index over all users, so a full scan is right for a one-off).
const targets = [];
let exclusiveStartKey;
for (let page = 0; page < 1000; page++) {
  const res = await ddb.send(
    new ScanCommand({
      TableName: TABLE,
      FilterExpression: "begins_with(#sk, :p) AND #st = :ready AND attribute_not_exists(#del)",
      ProjectionExpression: "PK, SK, version, #st, embeddedVersion, updatedAt",
      ExpressionAttributeNames: { "#sk": "SK", "#st": "status", "#del": "deleted" },
      ExpressionAttributeValues: { ":p": "RECIPE#", ":ready": "ready" },
      ExclusiveStartKey: exclusiveStartKey,
    }),
  );
  for (const item of res.Items ?? []) targets.push(item);
  if (!res.LastEvaluatedKey) break;
  exclusiveStartKey = res.LastEvaluatedKey;
}
console.log(`ready current recipes found: ${targets.length}`);

// BatchGet the docs for the candidates that actually need a (re-)embed.
const needs = targets.filter((t) => t.embeddedVersion !== t.version);
const items = new Map();
for (let i = 0; i < needs.length; i += 100) {
  const res = await ddb.send(
    new BatchGetCommand({
      RequestItems: {
        [TABLE]: {
          Keys: needs.slice(i, i + 100).map((t) => ({ PK: t.PK, SK: t.SK })),
          ProjectionExpression: "PK, SK, version, #st, #doc",
          ExpressionAttributeNames: { "#st": "status", "#doc": "doc" },
        },
      },
    }),
  );
  for (const item of res.Responses?.[TABLE] ?? []) {
    items.set(`${item.PK}|${item.SK}`, item);
  }
}

let embedded = 0;
let skipped = 0;
let failed = 0;
for (const t of needs) {
  const item = items.get(`${t.PK}|${t.SK}`);
  if (!item || t.embeddedVersion === item.version) { skipped++; continue; }
  if (dry) { console.log(`would embed: ${t.SK} (version ${item.version})`); skipped++; continue; }
  const pk = String(item.PK);
  if (!pk.startsWith("USER#")) { failed++; continue; } // never seen in practice; refuse the guess
  const sub = pk.slice("USER#".length);
  const recipeId = recipeIdFromSk(String(item.SK));
  try {
    const vector = await embedText(buildIndexText(item.doc));
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: userPk(sub), SK: item.SK },
        UpdateExpression: "SET #e = :emb, #ev = :ver, #em = :model, #vo = :vo, #dim = :dims",
        ConditionExpression: "#v = :ver AND #st = :ready",
        ExpressionAttributeNames: {
          "#e": "embedding", "#ev": "embeddedVersion", "#em": "embeddingModel",
          "#vo": "vecOwner", "#dim": "vectorDimensions", "#v": "version", "#st": "status",
        },
        ExpressionAttributeValues: {
          ":emb": vector,
          ":ver": item.version,
          ":model": process.env.EMBED_MODEL_ID,
          ":vo": sub,
          ":dims": 512,
          ":ready": "ready",
        },
      }),
    );
    embedded++;
    if (embedded % 10 === 0) console.log(`embedded=${embedded} failed=${failed} (at ${recipeId})`);
  } catch (err) {
    failed++;
    console.error(`failed ${recipeId}: ${err.name ?? ""} ${err.message}`);
  }
}
console.log(`done: embedded=${embedded} skipped=${skipped} failed=${failed}`);
if (failed > 0) process.exitCode = 1;
