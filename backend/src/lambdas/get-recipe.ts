import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ApiError, api, getSub } from "../lib/api.js";
import { ddb, recipeSk, tableName, userPk } from "../lib/table.js";
import { presignDownloads } from "../lib/presign.js";
import { isUuid } from "../lib/uuid.js";

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipeIdRaw = event.pathParameters?.["recipeId"];
  if (!isUuid(recipeIdRaw)) throw new ApiError(404, "recipe not found");

  const item = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: { PK: userPk(sub), SK: recipeSk(recipeIdRaw) },
    }),
  );
  const recipe = item.Item;
  if (!recipe) throw new ApiError(404, "recipe not found");

  const imageKeys = Array.isArray(recipe["imageKeys"]) ? (recipe["imageKeys"] as string[]) : [];
  const imageUrls = await presignDownloads(imageKeys);

  return {
    status: 200,
    body: {
      recipeId: recipeIdRaw,
      name: typeof recipe["displayName"] === "string" ? recipe["displayName"] : null,
      status: recipe["status"],
      statusMessage: recipe["statusMessage"] ?? null,
      version: recipe["version"],
      doc: recipe["doc"] ?? null,
      madeDates: Array.isArray(recipe["madeDates"]) ? (recipe["madeDates"] as string[]) : [],
      lastMade: typeof recipe["lastMade"] === "string" ? recipe["lastMade"] : null,
      imageKeys,
      imageUrls,
    },
  };
});
