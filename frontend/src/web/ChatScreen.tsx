/**
 * Chat screen (chat step 4): a plain text chat with the recipe assistant.
 * The transcript lives in component state (the backend is stateless per
 * turn); one send = one POST /chat with the full history. Voice is attached
 * to the same tool surface in a later step (see CONTRACT.md).
 */

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, sendChatTurn } from '../api';
import type { ChatMessage } from '../types';
import { ErrorNotice } from './errors';

const OPENER: ChatMessage = {
  role: 'assistant',
  content:
    "Hi! I can help you find a recipe, answer questions about it, or save a note on it — say what you're after.",
};

export default function ChatScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  // The transcript sent to the API excludes the local opener (the server
  // requires the first message to be from the user).
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [stoppedEarly, setStoppedEarly] = useState(false);
  // Focused-recipe hand-off: /chat is stateless per turn (history is text-only),
  // so the response echoes back which recipe the turn acted on and we send it
  // again next time — the assistant resolves "that recipe" without a lookup.
  const [focusedRecipeId, setFocusedRecipeId] = useState<string | undefined>(undefined);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [history, pending]);

  async function send() {
    const content = input.trim();
    if (content === '' || pending) return;
    const sent = [...history, { role: 'user' as const, content }];
    setHistory(sent);
    setInput('');
    setError(null);
    setStoppedEarly(false);
    setPending(true);
    try {
      const response = await sendChatTurn(sent.filter((_, i) => i > 0), focusedRecipeId);
      setFocusedRecipeId(response.currentRecipeId ?? focusedRecipeId);
      setHistory([
        ...sent,
        ...(response.reply === ''
          ? [{ role: 'assistant' as const, content: 'I could not finish that in one turn — try narrowing the request.' }]
          : [{ role: 'assistant' as const, content: response.reply }]),
      ]);
      setStoppedEarly(response.stoppedEarly);
    } catch (err) {
      // Keep the user's message visible; show what happened underneath.
      setError(err);
      if (err instanceof ApiError && err.status === 429) {
        setHistory([
          ...sent,
          { role: 'assistant', content: 'You are going a bit fast — give it a few seconds and try again.' },
        ]);
      }
    } finally {
      setPending(false);
    }
  }

  function reset() {
    setHistory([OPENER]);
    setError(null);
    setStoppedEarly(false);
  }

  return (
    <div className="chat">
      <div className="card chat-card">
        <div className="chat-head">
          <h1>Chef chat</h1>
          <button type="button" className="button subtle" onClick={reset} disabled={pending}>
            New conversation
          </button>
        </div>
        {stoppedEarly && (
          <div className="banner banner-error" role="status">
            The assistant hit its tool budget mid-turn — continue in a new message.
          </div>
        )}
        <div className="chat-log" aria-live="polite">
          {history.map((message, index) => (
            <div
              key={index}
              className={`chat-bubble ${message.role === 'user' ? 'chat-user' : 'chat-assistant'}`}
            >
              {message.content}
            </div>
          ))}
          {pending && <div className="chat-bubble chat-assistant chat-typing">Working…</div>}
          <div ref={endRef} />
        </div>
        {error ? <ErrorNotice error={error} /> : null}
        <form
          className="chat-input-row"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <input
            className="chat-input"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Ask about your recipes…"
            disabled={pending}
            aria-label="Message"
            autoFocus
          />
          <button type="submit" className="button primary chat-send" disabled={pending || input.trim() === ''}>
            Send
          </button>
        </form>
        {error instanceof ApiError && error.status === 503 && (
          <p className="muted">Search is warming up on the server — try again in a minute.</p>
        )}
        <p className="muted chat-footnote">
          The assistant can only see your recipes and will confirm before saving anything.{' '}
          <Link to="/">Back to recipes</Link>.
        </p>
      </div>
    </div>
  );
}
