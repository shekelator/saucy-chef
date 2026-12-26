/**
 * POST /recipes/{recipeId}/made — "I made this!": appends a timestamp to the
 * recipe's madeDates list and updates lastMade. Same-day marks are refused
 * by condition (idempotent: returns the existing state instead of double-
 * counting); missing/foreign recipes are 404 like everywhere else.
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError, api, getSub } from "../lib/api.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { isUuid } from "../lib/uuid.js";

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipeId = event.pathParameters?.["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(404, "recipe not found");

  const now = new Date().toISOString();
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
      const made = Array.isArray(item.Item["madeDates"])
        ? (item.Item["madeDates"] as string[])
        : [];
      return {
        status: 200,
        body: { recipeId, madeDates: made, lastMade: item.Item["lastMade"] ?? null },
      };
    }
    throw err;
  }
  return { status: 200, body: { recipeId, lastMade: now } };
});
