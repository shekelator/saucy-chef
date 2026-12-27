/**
 * "I made this!" core (`POST /recipes/{recipeId}/made` HTTP endpoint and the
 * recipe-tools Lambda share it): appends a timestamp to the recipe's
 * madeDates and updates lastMade. Same-calendar-day marks are refused by
 * condition and answered idempotently with the existing state (no
 * double-count); missing and deleted recipes raise 404-shaped ApiError.
 */

import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError } from "./api.js";
import { ddb, recipeSk, tableName, userPk } from "./table.js";

export interface MadeResult {
  recipeId: string;
  lastMade: string;
  madeDates: string[];
  /** true when the same day was already marked (request was a repeat). */
  alreadyMadeToday: boolean;
}

export async function markMade(sub: string, recipeId: string, now = new Date().toISOString()): Promise<MadeResult> {
  const today = now.slice(0, 10);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
        UpdateExpression:
          "SET #m = list_append(if_not_exists(#m, :empty), :tList), #lm = :t, #ua = :now",
        ConditionExpression:
          "attribute_exists(#pk) AND attribute_exists(#sk)" +
          " AND (attribute_not_exists(#lm) OR NOT begins_with(#lm, :today)) AND #st <> :deleted",
        ExpressionAttributeNames: {
          "#pk": "PK", // attribute_exists, not user input — no upserts for made-up ids
          "#sk": "SK",
          "#m": "madeDates",
          "#lm": "lastMade",
          "#ua": "updatedAt",
          "#st": "status",
        },
        ExpressionAttributeValues: {
          ":empty": [],
          ":tList": [now], // list_append appends lists, not scalars
          ":t": now,
          ":today": today,
          ":deleted": "deleted",
          ":now": now,
        },
      }),
    );
    return { recipeId, lastMade: now, madeDates: [], alreadyMadeToday: false };
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      // either the recipe does not exist (404) or it was already marked today
      const item = await ddb.send(
        new GetCommand({
          TableName: tableName(),
          Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
        }),
      );
      if (!item.Item) throw new ApiError(404, "recipe not found");
      const made = Array.isArray(item.Item["madeDates"]) ? (item.Item["madeDates"] as string[]) : [];
      return {
        recipeId,
        lastMade: (item.Item["lastMade"] as string) ?? now,
        madeDates: made,
        alreadyMadeToday: true,
      };
    }
    throw err;
  }
}
