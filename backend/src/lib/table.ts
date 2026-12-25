/**
 * Single-table access for the saucy-chef MVP (see ../docs/CONTRACT.md).
 *
 * Keys are PK/SK (USER#<sub> / RECIPE#<id> / VER#<id>#<version>), so the table
 * already matches the full storage plan (no index needed for the MVP flows).
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { requireEnv } from "./env.js";

export function tableName(): string {
  return requireEnv("TABLE_NAME");
}

/** Adaptively retried; kept as a single instance per Lambda sandbox. */
export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ retryMode: "adaptive" }), {
  marshallOptions: { removeUndefinedValues: true },
});

export function userPk(sub: string): string {
  return `USER#${sub}`;
}

export function recipeSk(recipeId: string): string {
  return `RECIPE#${recipeId}`;
}

export function snapshotSk(recipeId: string, version: number): string {
  return `VER#${recipeId}#${String(version).padStart(6, "0")}`;
}

export function recipeIdFromSk(sk: string): string {
  if (!sk.startsWith("RECIPE#")) throw new Error(`not a recipe SK: ${sk}`);
  return sk.slice("RECIPE#".length);
}
