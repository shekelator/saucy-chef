/**
 * Compatibility shim for the SHARED api layer (imports ../frontend/src/api.ts
 * untouched): under exactOptionalPropertyTypes the web's
 * `body: body !== undefined ? … : undefined` violates the DOM's RequestInit
 * (typed `body?: BodyInit | null` — no `undefined`, and the web tsconfig does
 * not set the flag). This file adds ONE ambient overload that accepts
 * `body?: BodyInit | null | undefined`; overload resolution falls through to
 * it whenever the stricter lib.dom overload rejects an optional body. The
 * equivalent upstream fix is a 3-line change in frontend/src/requestCall
 * (spread `body` only when defined); once that lands, delete this file.
 *
 * Nothing here changes runtime behavior: React Native's fetch takes the same
 * shapes and ignores an explicitly-undefined body.
 */

interface FetchRequestInit extends Omit<RequestInit, 'body'> {
  body?: BodyInit | null | undefined;
}

declare function fetch(input: string | URL | Request, init?: FetchRequestInit): Promise<Response>;
