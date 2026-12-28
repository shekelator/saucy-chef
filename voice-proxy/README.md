# voice-proxy

Voice step 5, full track: a single small always-on service that bridges the
browser WebSocket to Bedrock Nova 2 Sonic's bidirectional stream.

- Cognito JWT verified from JWKS (`jose`) on the client's first frame; the
  token is never logged.
- Audio relay: in `PCM 16 kHz mono 16-bit` (base64 in JSON frames), out
  `PCM 24 kHz mono 16-bit` (base64), per the Nova 2 Sonic guide.
- Tool calls: Nova `toolUse` events are executed through the internal
  `recipe-tools` Lambda with the **verified sub** — same ownership model as
  text chat; the model never touches data directly.
- Guards: one active session per sub (new connect replaces), ≤20 min voice
  sessions, Nova connections renewed during user silence (8-min AWS cap)
  with a short transcript replay for continuity.

Protocol lives in `src/server.ts` header and `../docs/CONTRACT.md`
(§ Voice). Field-shape details for the Nova stream were verified live by
`backend/scripts/sonic-probe.mjs` — keep that header in sync.

Cost: ~$25–30/mo for 1 Fargate task + the ALB, plus Bedrock usage.
