#!/usr/bin/env node
/**
 * Deploy-gate helper: adds the `recipeVectors` vector index to the existing
 * table, because the CloudFormation GlobalTable handler does not materialize
 * VectorIndexes on resource UPDATE (the SDK/CLI UpdateTableRequest gained
 * `VectorIndexUpdates` after our original SDK version — CreateTable-time
 * indexes worked, update-time adds are silently dropped by the handler).
 *
 * Idempotent: skips when the index already exists, then polls until
 * IndexStatus=ACTIVE and Backfilling=false (SearchVectors 400s until then,
 * per the DynamoDB vector search docs).
 *
 * Usage: TABLE_NAME=<name> node scripts/add-vector-index.mjs
 */
import { DynamoDBClient, UpdateTableCommand, DescribeTableCommand } from "@aws-sdk/client-dynamodb";

const table = require0("TABLE_NAME");
const INDEX = "recipeVectors";
const region = process.env.AWS_REGION || "us-east-1";
const client = new DynamoDBClient({});

function require0(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name}`);
  return v;
}

const describe = () =>
  client.send(new DescribeTableCommand({ TableName: table })).then((r) => r.Table);

const current = await describe();
const existing = current.VectorIndexes ?? [];
if (existing.length) {
  console.log(JSON.stringify({ msg: "vector index already present", idx: existing }));
} else {
  console.log(JSON.stringify({ msg: "creating vector index", table }));
  const res = await client.send(
    new UpdateTableCommand({
      TableName: table,
      VectorIndexUpdates: [
        {
          Create: {
            IndexName: INDEX,
            VectorAttribute: { AttributeName: "embedding" },
            Dimensions: 512,
            DistanceFunction: "COSINE",
            SearchSchema: [
              { AttributeName: "vecOwner", SearchSchemaElementType: "HASH" },
            ],
            Projection: { ProjectionType: "KEYS_ONLY" },
          },
        },
      ],
    }),
  );
  console.log(JSON.stringify({ msg: "update-table accepted", status: res.TableDescription?.TableStatus }));
}

let n = 0;
for (;;) {
  const t = await describe();
  const idx = (t.VectorIndexes ?? []).find((v) => v.IndexName === INDEX);
  if (idx && idx.IndexStatus === "ACTIVE" && !idx.Backfilling) {
    console.log(JSON.stringify({ msg: "vector index ACTIVE", index: idx }));
    break;
  }
  if (++n > 60) {
    console.log(JSON.stringify({ msg: "vector index not ACTIVE", index: idx }));
    process.exitCode = 1;
    break;
  }
  console.log(`waiting for ${INDEX} ACTIVE (${n}) …`);
  await new Promise((r) => setTimeout(r, 10_000));
}
