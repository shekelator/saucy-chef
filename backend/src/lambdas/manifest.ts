import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { api, getSub } from "../lib/api.js";
import { ddb, recipeIdFromSk, tableName, userPk } from "../lib/table.js";

const PAGE_LIMIT = 200;
const MAX_PAGES = 50;

export interface ManifestEntry {
  recipeId: string;
  name: string | null;
  lastMade: string | null;
  version: number;
  status: string;
  deleted: boolean;
  updatedAt: string;
}

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipes = await loadManifest(userPk(sub));
  return { status: 200, body: { recipes } };
});

/** Single Query on PK with SK begins_with RECIPE# (no index), fully drained. */
export async function loadManifest(pk: string): Promise<ManifestEntry[]> {
  const recipes: ManifestEntry[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await ddb.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: "#pk = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeNames: { "#pk": "PK" },
        ExpressionAttributeValues: { ":pk": pk, ":prefix": "RECIPE#" },
        ExclusiveStartKey: exclusiveStartKey,
        Limit: PAGE_LIMIT,
      }),
    );
    for (const item of result.Items ?? []) {
      recipes.push({
        recipeId: recipeIdFromSk(String(item["SK"])),
        name: typeof item["displayName"] === "string" ? item["displayName"] : null,
        lastMade: typeof item["lastMade"] === "string" ? item["lastMade"] : null,
        version: Number(item["version"] ?? 0),
        status: String(item["status"] ?? "unknown"),
        deleted: item["deleted"] === true,
        updatedAt: String(item["updatedAt"] ?? ""),
      });
    }
    const lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!lastKey) break;
    exclusiveStartKey = lastKey;
  }
  return recipes;
}
