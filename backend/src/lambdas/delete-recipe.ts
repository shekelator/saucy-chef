/**
 * DELETE /recipes/{recipeId} — soft delete the caller's recipe.
 *
 * Sets status "deleted" (+ deletedAt flag), removes `doc` and any
 * statusMessage from the current item; snapshots under VER#… stay untouched
 * (immutable history, per the plan). S3 images are intentionally kept —
 * they are cleaned up with the account, not the recipe. Idempotent: a second
 * delete of the same recipe returns 200 again.
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError, api, getSub } from "../lib/api.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { isUuid } from "../lib/uuid.js";

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipeId = event.pathParameters?.["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(404, "recipe not found");

  const now = new Date().toISOString();
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: { PK: userPk(sub), SK: recipeSk(recipeId) },
        UpdateExpression: "SET #st = :st, #del = :true, #da = :now, #ua = :now REMOVE #doc, #sm",
        ConditionExpression: "attribute_exists(#pk) AND attribute_exists(#sk)",
        ExpressionAttributeNames: {
          "#pk": "PK",
          "#sk": "SK",
          "#st": "status",
          "#del": "deleted",
          "#da": "deletedAt",
          "#ua": "updatedAt",
          "#doc": "doc",
          "#sm": "statusMessage",
        },
        ExpressionAttributeValues: {
          ":st": "deleted",
          ":true": true,
          ":now": now,
        },
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
      throw new ApiError(404, "recipe not found");
    }
    throw err;
  }
  return { status: 200, body: { recipeId, deleted: true, deletedAt: now } };
});
