/**
 * Voice session client — the Expo implementation of the WebSocket protocol
 * documented in voice-proxy/src/server.ts and docs/CONTRACT.md § Voice
 * (branch `voice-full`):
 *
 *   → {type:"auth",  token}              Cognito access JWT (never logged)
 *   → {type:"start", focusedRecipeId?}   seed the connection focus
 *   → {type:"speech", audio}             base64 PCM 16 kHz mono 16-bit ~100 ms
 *   → {type:"end"}                       client hangs up
 *   ← ready / transcript / reply (audio 24 kHz) / tool / state / notice
 *
 * Deliberately similar to frontend/src/web/VoiceScreen.tsx (the behavioral
 * reference) but screen-agnostic: it owns only the socket and its state.
 * Reconnects are ALWAYS manual — the user taps Talking again (same rule as
 * the web client); the proxy is also UNDEPLOYED right now, so the common
 * case is a connect error that must surface as a readable notice.
 */

export type VoiceSessionState = 'closed' | 'connecting' | 'live';

/** Frames the proxy pushes to the client, normalized from JSON. */
export type ProxyFrame =
  | { kind: 'ready' }
  | { kind: 'transcript'; text: string }
  | { kind: 'reply'; audio: string | null }
  | { kind: 'tool'; tool: string; ok: boolean }
  | { kind: 'state'; focusedRecipeId: string }
  | { kind: 'interrupted' }
  | { kind: 'notice'; message: string }
  | { kind: 'end' };

export interface VoiceSessionHandlers {
  /** Connection state transitions (one per actual change). */
  onState: (state: VoiceSessionState) => void;
  onFrame: (frame: ProxyFrame) => void;
}

export class VoiceSession {
  private readonly url: string;
  private readonly handlers: VoiceSessionHandlers;
  private readonly focusedRecipeId: string | undefined;
  private ws: WebSocket | null = null;
  private state: VoiceSessionState = 'closed';

  constructor(url: string, handlers: VoiceSessionHandlers, focusedRecipeId?: string) {
    this.url = url;
    this.handlers = handlers;
    this.focusedRecipeId = focusedRecipeId;
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  /** Connect + auth. The token is passed straight through and never logged;
   * the wire only ever sees one copy in the auth frame, like the web client. */
  connect(token: string): void {
    if (this.ws !== null) return;
    this.setState('connecting');
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
    };
    ws.onmessage = (event) => {
      const frame = parseFrame(event.data);
      if (frame === null) return;
      // The proxy starts the session engine when it sees `start`; the web
      // client sends it after `ready` — mirror that ordering.
      if (frame.kind === 'ready') {
        this.setState('live');
        ws.send(JSON.stringify({ type: 'start', ...(this.focusedRecipeId !== undefined ? { focusedRecipeId: this.focusedRecipeId } : {}) }));
      }
      this.handlers.onFrame(frame);
    };
    ws.onerror = () => {
      // Details are opaque by browser spec; surface a readable notice.
      this.handlers.onFrame({ kind: 'notice', message: 'Voice connection problem — the proxy may not be deployed.' });
    };
    ws.onclose = () => {
      this.ws = null;
      this.setState('closed');
    };
  }

  /** One base64 PCM 16 kHz chunk (≈100 ms), only while live. */
  sendSpeech(audio: string): void {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'speech', audio }));
    }
  }

  /** Graceful hang-up: `end` frame, then socket close. */
  end(): void {
    const ws = this.ws;
    if (ws !== null) {
      try {
        ws.send(JSON.stringify({ type: 'end' }));
        ws.close(1000, 'bye');
      } catch {
        // closing twice or a socket already gone is not an error for us
      }
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
    }
    this.ws = null;
    this.setState('closed');
  }

  private setState(state: VoiceSessionState): void {
    if (this.state === state) return;
    this.state = state;
    this.handlers.onState(state);
  }
}

function parseFrame(raw: unknown): ProxyFrame | null {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (msg['type']) {
    case 'ready':
      return { kind: 'ready' };
    case 'transcript':
      return { kind: 'transcript', text: String(msg['text'] ?? '') };
    case 'reply':
      return {
        kind: 'reply',
        audio: typeof msg['audio'] === 'string' ? msg['audio'] : null,
      };
    case 'tool':
      return { kind: 'tool', tool: String(msg['tool'] ?? ''), ok: msg['ok'] === true };
    case 'state': {
      const focus = msg['focusedRecipeId'];
      return { kind: 'state', focusedRecipeId: typeof focus === 'string' ? focus : '' };
    }
    case 'notice':
      return msg['message'] === 'interrupted'
        ? { kind: 'interrupted' }
        : { kind: 'notice', message: String(msg['message'] ?? '') };
    case 'end':
      return { kind: 'end' };
    default:
      return null;
  }
}
