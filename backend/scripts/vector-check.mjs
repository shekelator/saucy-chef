#!/usr/bin/env node
/**
 * Deploy-gate for the vector index (chat/search step 1). Verifies, against
 * the live table:
 *
 *  1. `recipeVectors` exists and reports ACTIVE (DescribeTable).
 *  2. A real SearchVectors call succeeds (per the storage plan, ACTIVE ≠
 *     ready — retry until the ValidationException goes away).
 *  3. Scope leak check: with a vecOwner that belongs to nobody, the search
 *     returns [] — never results. With PROBE_USER=<sub> set, a search for
 *     that user's vector store is also run and every hit's PK must belong
 *     to PROBE_USER.
 *
 * Run from backend/ after `npm run build`:
 *
 *   TABLE_NAME=<name> node scripts/vector-check.mjs [--wait]
 */
import { SearchVectorsCommand, DescribeTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import { embedText } from "../dist/lib/embed.js";
import { tableName } from "../dist/lib/table.js";

const table = tableName();
const wait = process.argv.includes("--wait");
const probeUser = process.env.PROBE_USER;

const region = process.env.AWS_REGION || "us-east-1";
// NOTE: describe via the SDK, not the AWS CLI — the pinned local CLI model
// omits VectorIndexes from DescribeTable responses (it predates the field),
// which makes an ACTIVE index look absent and stalls the gate.
const ddb = new DynamoDBClient({});
const describe = async () => {
  const res = await ddb.send(new DescribeTableCommand({ TableName: table }));
  return res.Table;
};

// 1. table-level ACTIVE status, with polling (`--wait`) for a fresh deploy.
let description = await describe();
console.log(`table ${table}: status=${description.TableStatus ?? description.Table?.TableStatus ?? "n/a"}`);
const vecIndex = () => description.VectorIndexes ?? description.GlobalTableVectorIndexes ?? [];
const deadline = Date.now() + 10 * 60 * 1000;
while (vecIndex().length === 0 || (vecIndex()[0]?.Status ?? "ACTIVE") !== "ACTIVE") {
  if (!wait || Date.now() > deadline) {
    console.error(JSON.stringify({ msg: "vector index not ACTIVE", state: vecIndex() }));
    process.exit(1);
  }
  console.log("waiting for vector index ACTIVE …");
  await sleep(15_000);
  description = await describe();
}
console.log(`vector index ${vecIndex()[0].IndexName}: ACTIVE`);

// 2. a REAL SearchVectors that returns [] for a token owner proves the index
//    answers (ready) and that the HASH condition actually scopes results.
const probeVector = Array.from({ length: 512 }, () => Math.random() * 2 - 1);
const noopOwner = `probe-${randomUUID()}`;
let ready = false;
for (let attempt = 1; attempt <= 40; attempt++) {
  try {
    const res = await sendSearch(probeVector, noopOwner);
    if ((res.SearchResults ?? []).length !== 0) {
      console.error("LEAK: a search with an unknown vecOwner returned non-empty results");
      process.exit(1);
    }
    ready = true;
    break;
  } catch (err) {
    const transient = err?.name === "ValidationException" || err?.name === "ResourceNotFoundException";
    if (!transient || attempt === (wait ? 40 : 1)) {
      console.error(`SearchVectors failed: ${err?.name}: ${err?.message}`);
      process.exit(1);
    }
    console.log("index starting up (ACTIVE ≠ ready), retrying …");
    await sleep(15_000);
  }
}
console.log(`SearchVectors ready (leak check clean): ready=${ready}`);

// 3. optional real-user probe: results must all belong to PROBE_USER.
if (probeUser) {
  const res = await sendSearch(probeVector, probeUser);
  const results = res.SearchResults ?? [];
  for (const r of results) {
    if (r.Item?.PK?.S !== `USER#${probeUser}`) {
      console.error(`LEAK: result for another owner: ${JSON.stringify(r.Item?.PK, null, 0)}`);
      process.exit(1);
    }
  }
  console.log(`owner-scope check for PROBE_USER: ${results.length} results, all owned`);
}

async function sendSearch(vector, owner) {
  const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
  const client = new DynamoDBClient({ region, retryMode: "adaptive" });
  return client.send(
    new SearchVectorsCommand({
      TableName: table,
      IndexName: "recipeVectors",
      SearchVector: vector.map((v) => ({ N: String(v) })),
      TopK: 10,
      SearchConditionExpression: "#o = :owner",
      ExpressionAttributeNames: { "#o": "vecOwner" },
      ExpressionAttributeValues: { ":owner": { S: owner } },
      ProjectionExpression: "PK,SK",
    }),
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A real Titan embedding is a better probe than the random vector (it
// exercises the exact query path search-semantic.ts uses). Non-fatal.
if (process.env.EMBED_MODEL_ID) {
  try {
    const emb = await embedText("smoke test: how much stock do I need for the tortilla soup");
    const res = await sendSearch(emb, probeUser ?? noopOwner);
    console.log(`titan-embedded search: ${res.SearchResults?.length ?? 0} results`);
  } catch (err) {
    console.error(`titan real-query probe failed (non-fatal, index answered already): ${err?.message}`);
  }
}
