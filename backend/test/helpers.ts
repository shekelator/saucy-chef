import type { APIGatewayProxyEventV2 } from "aws-lambda";

/** Cognito-style sub used across the handler tests. */
export const TEST_SUB = "11111111-2222-4333-8444-555555555555";
export const RECIPE_ID = "aabbccdd-1234-4999-8abc-000000000001";
export const IMAGE_ID = "eeeeeeee-2222-4111-9fff-000000000002";

export interface ApiResult {
  statusCode: number;
  body: string;
}

export function bodyOf(result: ApiResult): any {
  return JSON.parse(result.body);
}

/** Minimal API Gateway v2 (HTTP API) event with Cognito JWT claims. */
export function makeEvent(
  opts: {
    body?: unknown;
    /** null = signed in but no claims (should 401) */
    sub?: string | null;
    pathParameters?: Record<string, string> | null;
  } = {},
): APIGatewayProxyEventV2 {
  const authorizer =
    opts.sub === null
      ? undefined
      : { jwt: { claims: { username: "chef", sub: opts.sub ?? TEST_SUB } } };
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/",
    rawQueryString: "",
    cookies: [],
    headers: {},
    requestContext: {
      accountId: "000000000000",
      apiId: "apiid",
      domainName: "api.example.com",
      http: {
        method: "POST",
        path: "/",
        protocol: "HTTP/1.1",
        sourceIp: "1.2.3.4",
        userAgent: "vitest",
      },
      requestId: "req-1",
      routeKey: "$default",
      stage: "$default",
      time: "01/Jan/2026:00:00:00 +0000",
      timeEpoch: 0,
      ...(authorizer ? { authorizer } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
    pathParameters: opts.pathParameters === null ? undefined : opts.pathParameters,
  } as unknown as APIGatewayProxyEventV2;
}

/** The user's single canonical image key for tests. */
export function imageKey(imageId: string, sub: string = TEST_SUB): string {
  return `users/${sub}/images/${imageId}`;
}
