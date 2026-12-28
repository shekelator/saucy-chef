/**
 * POST /recipes/{recipeId}/made — HTTP wrapper around `markMade`
 * (lib/made.ts, shared with the recipe-tools Lambda).
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ApiError, api, getSub } from "../lib/api.js";
import { markMade } from "../lib/made.js";
import { isUuid } from "../lib/uuid.js";

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const recipeId = event.pathParameters?.["recipeId"];
  if (!isUuid(recipeId)) throw new ApiError(404, "recipe not found");

  const result = await markMade(sub, recipeId);
  if (result.alreadyMadeToday) {
    return {
      status: 200,
      body: { recipeId, madeDates: result.madeDates, lastMade: result.lastMade },
    };
  }
  return { status: 200, body: { recipeId, lastMade: result.lastMade } };
});
