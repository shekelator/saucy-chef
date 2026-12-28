/**
 * Semantic search core (chat steps 1/3): embeds a query and runs
 * `SearchVectors` against `recipeVectors` with the HASH condition pinned to
 * the verified sub, joins hits to current items, drops deleted/non-ready
 * entries. The HTTP endpoint (search-semantic.ts) and the recipe-tools
 * Lambda share this function so scoping rules exist in exactly one place.
 */

import { DynamoDBClient, SearchVectorsCommand } from "@aws-sdk/client-dynamodb";
import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError } from "./api.js";
import { ddb, recipeIdFromSk, tableName, userPk } from "./table.js";
import { embedText, VECTOR_INDEX_NAME } from "./embed.js";

const region = process.env.AWS_REGION || "us-east-1";
/** Raw client is required: SearchVectors uses typed AttributeValues. */
const rawDdb = new DynamoDBClient({ region, retryMode: "adaptive" });

export interface SearchHit {
  recipeId: string;
  score: number;
  name: string | null;
}

export async function semanticSearch(sub: string, query: string, limit: number): Promise<SearchHit[]> {
  const vector = await embedText(query);
  let items;
  try {
    const res = await rawDdb.send(
      new SearchVectorsCommand({
        TableName: tableName(),
        IndexName: VECTOR_INDEX_NAME,
        // COSINE: k smallest scores are most similar; the service sorts.
        SearchVector: vector.map((v) => ({ N: String(v) })),
        TopK: limit,
        SearchConditionExpression: "#o = :owner",
        ExpressionAttributeNames: { "#o": "vecOwner" },
        ExpressionAttributeValues: { ":owner": { S: sub } },
        ProjectionExpression: "PK,SK",
      }),
    );
    items = res.SearchResults ?? [];
  } catch (err) {
    const name = (err as { name?: string }).name;
    const message = (err as { message?: string }).message ?? "";
    if (name === "ValidationException" || name === "ResourceNotFoundException") {
      // Index still building (ACTIVE ≠ ready) — the deploy gate script
      // (vector-check.mjs) normally guarantees this before clients hit it.
      console.error(JSON.stringify({ msg: "search index not ready", error: message.slice(0, 300) }));
      throw new ApiError(503, "search index not ready yet, try again shortly");
    }
    throw err;
  }

  const hits = items
    .filter((r) => typeof r.Score === "number" && r.Item?.["PK"]?.S && r.Item?.["SK"]?.S)
    .filter((r) => r.Item?.["PK"]?.S === userPk(sub)); // vecOwner filter + PK re-check (defense in depth)
  if (hits.length === 0) return [];

  // Join hit keys to current items (BatchGet max 100; the callers cap TopK
  // at 50).
  const batch = await ddb.send(
    new BatchGetCommand({
      RequestItems: {
        [tableName()]: {
          Keys: hits.map((r) => ({
            PK: (r.Item as { PK: { S: string } }).PK.S,
            SK: (r.Item as { SK: { S: string } }).SK.S,
          })),
          ProjectionExpression: "PK, SK, displayName, #st, #del",
          // `status` is a DynamoDB reserved keyword — must be aliased or the
          // BatchGet fails with ValidationException (caught live on deploy).
          ExpressionAttributeNames: { "#del": "deleted", "#st": "status" },
        },
      },
    }),
  );
  const byKey = new Map<string, { name: string | null; ok: boolean }>();
  for (const item of batch.Responses?.[tableName()] ?? []) {
    byKey.set(`${item["PK"]}|${item["SK"]}`, {
      name: typeof item["displayName"] === "string" ? item["displayName"] : null,
      ok: item["status"] === "ready" && item["deleted"] !== true,
    });
  }

  const results: SearchHit[] = [];
  for (const r of hits) {
    const item = r.Item as { PK: { S: string }; SK: { S: string } };
    const info = byKey.get(`${item.PK.S}|${item.SK.S}`);
    if (!info?.ok) continue; // deleted / re-inflight recipe: leave it out
    results.push({
      recipeId: recipeIdFromSk(item.SK.S),
      score: Math.round((r.Score as number) * 1e6) / 1e6,
      name: info.name,
    });
  }
  return results;
}
