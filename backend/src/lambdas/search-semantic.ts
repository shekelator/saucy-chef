/**
 * POST /search/semantic — HTTP wrapper around `semanticSearch` (lib/search.ts).
 * Eventual consistency: a just-saved recipe may lag a few seconds behind its
 * embedding (the stream re-embeds it); callers fall back to keyword matches.
 */

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ApiError, api, getSub, parseBody } from "../lib/api.js";
import { semanticSearch } from "../lib/search.js";

const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 50;
const QUERY_MAX_CHARS = 500;

export const handler = api(async (event: APIGatewayProxyEventV2) => {
  const sub = getSub(event);
  const body = parseBody(event) as Record<string, unknown>;
  const query = body["query"];
  if (typeof query !== "string" || query.trim() === "") throw new ApiError(400, "missing field query");
  if (query.length > QUERY_MAX_CHARS) throw new ApiError(400, "query too long (max 500 chars)");

  let limit = LIMIT_DEFAULT;
  const rawLimit = body["limit"];
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit)) throw new ApiError(400, "limit must be an integer");
    limit = rawLimit;
  }
  if (limit < 1 || limit > LIMIT_MAX) throw new ApiError(400, `limit must be 1..${LIMIT_MAX}`);

  const results = await semanticSearch(sub, query, limit);
  return { status: 200, body: { results } };
});
