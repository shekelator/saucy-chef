/**
 * Voice screen (voice step 5, FULL track): live duplex session through the
 * voice-proxy (voice-proxy/, WSS → ALB → ECS Fargate) to Bedrock Nova 2
 * Sonic. Mic capture is 16 kHz mono PCM16 (getUserMedia + echoCancellation,
 * resampled by a 16 kHz AudioContext), the assistant's 24 kHz PCM reply
 * plays through a scheduled queue (realistic inter-chunk continuity), and
 * barge-in works: when Nova reports the user interrupted, pending playback
 * is dropped immediately.
 *
 * Session protocol (see ../docs/CONTRACT.md § Voice and voice-proxy/src/server.ts):
 * {type:'auth', token} → {type:'ready'} → {type:'start', focusedRecipeId?} →
 * {type:'speech', audio}… → proxy pushes {transcript}, {reply, audio},
 * {tool}, {state}, {notice}. One utterance-per-client-frame JSON envelope;
 * audio frames are base64 PCM.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { config } from '../config';
import { getAccessToken } from '../auth';
import type { ChatMessage } from '../types';

const OPENER: ChatMessage = {
  role: 'assistant',
  content:
    'Live voice: tap Talk and just speak — the assistant answers in its own voice, listens in real time, and can be interrupted mid-reply. Tap Done to hang up.',
};

const FRAME_MS = 100; // audio frame length

type ConnState = 'closed' | 'connecting' | 'ready';

export default function VoiceScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  const [conn, setConn] = useState<ConnState>('closed');
  const [notice, setNotice] = useState<string | null>(null);
  const [toolNote, setToolNote] = useState<string | null>(null);
  const [interim, setInterim] = useState('');
  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const sendCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const playQueueRef = useRef<AudioBufferSourceNode[]>([]);
  const nextPlayAtRef = useRef(0);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [history, interim]);

  const stopPlayback = useCallback(() => {
    for (const source of playQueueRef.current) {
      try {
        source.stop();
      } catch {
        /* already finished */
      }
    }
    playQueueRef.current = [];
    nextPlayAtRef.current = 0;
  }, []);

  const pushMessage = useCallback((message: ChatMessage) => {
    setHistory((h) => [...h, message]);
  }, []);

  /** Queue one base64 24 kHz PCM16 chunk for gapless-ish playback. */
  const queueAudio = useCallback(
    (base64Pcm: string) => {
      let ctx = playCtxRef.current;
      if (ctx === null) {
        ctx = new AudioContext({ sampleRate: 24000 });
        playCtxRef.current = ctx;
      }
      void ctx.resume();
      const bin = atob(base64Pcm);
      const samples = new Int16Array(bin.length / 2);
      for (let i = 0; i < samples.length; i++) {
        samples[i] = (bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)) as number;
      }
      const buf = ctx.createBuffer(1, samples.length, 24000);
      const data = buf.getChannelData(0);
      for (let i = 0; i < samples.length; i++) {
        data[i] = samples[i] / 32768;
      }
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.02, nextPlayAtRef.current);
      source.start(startAt);
      nextPlayAtRef.current = startAt + samples.length / 24000;
      playQueueRef.current.push(source);
      source.onended = () => {
        playQueueRef.current = playQueueRef.current.filter((s) => s !== source);
      };
    },
    [],
  );

  function connect() {
    if (!config.voiceWsUrl) {
      setNotice('Voice is not enabled on this deployment yet.');
      return;
    }
    setNotice(null);
    setToolNote(null);
    setConn('connecting');
    void (async () => {
      let token: string;
      try {
        token = await getAccessToken();
      } catch {
        setNotice('Sign in again to use voice.');
        setConn('closed');
        return;
      }
      const ws = new WebSocket(config.voiceWsUrl as string);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
      };
      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (msg['type']) {
          case 'ready':
            setConn('ready');
            setHistory([OPENER]);
            setNotice(null);
            ws.send(JSON.stringify({ type: 'start' }));
            void startMic(ws).catch((err) => {
              setNotice(err instanceof Error ? err.message : 'Microphone could not be started.');
              setConn('closed');
              stopVoice(false);
            });
            break;
          case 'transcript':
            setInterim(String(msg['text'] ?? ''));
            break;
          case 'reply': {
            if (typeof msg['audio'] === 'string') {
              queueAudio(msg['audio']);
              setInterim('');
            }
            break;
          }
          case 'tool':
            setToolNote(
              msg['ok'] === true ? `saved (${String(msg['tool'])})` : null,
            );
            break;
          case 'state': {
            const focus = msg['focusedRecipeId'];
            if (typeof focus === 'string' && focus !== '') {
              pushMessage({ role: 'assistant', content: `(current recipe: ${focus.slice(0, 8)}…)` });
            }
            break;
          }
          case 'notice':
            if (msg['message'] === 'interrupted') {
              stopPlayback(); // barge-in: the user spoke over the reply
            } else {
              setNotice(String(msg['message'] ?? ''));
            }
            break;
          case 'end':
            break;
          default:
            break;
        }
      };
      ws.onerror = () => setNotice('Voice connection problem.');
      ws.onclose = () => {
        setConn('closed');
        stopVoice(true);
      };
      return;
    })();
  }

  /**
   * getUserMedia + capture → proxy speech frames.
   * v2 (Safari fix): create the AudioContext at the DEVICE's native rate
   * (a forced 16 kHz context yields silence/garbage in Safari's media
   * pipeline) and resample in code to 16 kHz here — deterministic on every
   * browser. Failures surface (mic permission etc.), never swallowed.
   */
  async function startMic(ws: WebSocket) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    }).catch((err) => {
      throw new Error(err instanceof Error && /denied|Permission/i.test(err.message)
        ? 'Microphone permission was refused — allow it, then tap Talk again.'
        : 'Microphone could not be started (does the page have mic access?).');
    });
    micStreamRef.current = stream;
    const ctx = new AudioContext(); // native rate (typically 44.1k/48k)
    sendCtxRef.current = ctx;
    void ctx.resume();
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    // ScriptProcessorNode is deprecated but is the cross-browser choice here.
    const inRate = ctx.sampleRate;
    const OUT_RATE = 16000;
    const frameOut = (OUT_RATE * FRAME_MS) / 1000; // 1600 samples @16 kHz
    let pending = new Float32Array(0); // resampled 16 kHz samples awaiting frame packing
    let frac = 0; // fractional-sample position for the resampler
    processor.onaudioprocess = (event) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const input = event.inputBuffer.getChannelData(0);
      // Linear-interpolation resample input@inRate → OUT_RATE.
      const step = inRate / OUT_RATE;
      const outLen = Math.max(0, Math.floor((input.length - frac) / step));
      const resampled = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const p = frac + i * step;
        const i0 = Math.floor(p);
        const t = p - i0;
        const a = input[i0] ?? 0;
        const b = input[i0 + 1] ?? a;
        resampled[i] = a + (b - a) * t;
      }
      frac = ((frac + input.length) % step + step) % step;
      const combined = new Float32Array(pending.length + resampled.length);
      combined.set(pending);
      combined.set(resampled, pending.length);
      const frames = Math.floor(combined.length / frameOut);
      for (let f = 0; f < frames; f++) {
        const frame: Float32Array = f === frames - 1 && combined.length % frameOut === 0
          ? combined.subarray(f * frameOut, (f + 1) * frameOut)
          : combined.slice(f * frameOut, (f + 1) * frameOut);
        const pcm = new Int16Array(frameOut);
        for (let i = 0; i < frameOut; i++) {
          const s = Math.max(-1, Math.min(1, frame[i] ?? 0));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
        ws.send(JSON.stringify({ type: 'speech', audio: btoa(bin) }));
      }
      pending = combined.slice(frames * frameOut);
    };
    source.connect(processor);
    processor.connect(ctx.destination); // needed for Safari to actually fire
    processorRef.current = processor;
  }

  function stopVoice(quiet: boolean) {
    if (!quiet) {
      wsRef.current?.close(1000, 'bye');
    }
    wsRef.current = null;
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    void sendCtxRef.current?.close();
    sendCtxRef.current = null;
    stopPlayback();
    void playCtxRef.current?.close();
    playCtxRef.current = null;
    setInterim('');
  }

  function toggleVoice() {
    if (conn === 'closed') connect();
    else {
      stopVoice(false);
      setConn('closed');
    }
  }

  useEffect(
    () => () => {
      // unmount cleanup
      stopVoice(true);
    },
    [],
  );

  const proxyUrlKnown = Boolean(config.voiceWsUrl);

  return (
    <div className="voice-screen">
      <div className="voice-head">
        <h2>Voice (live)</h2>
        {!proxyUrlKnown && (
          <span className="voice-mute">not enabled on this deployment</span>
        )}
        <button type="button" className={`button ${conn === 'ready' ? '' : 'primary'}`} onClick={toggleVoice} disabled={!proxyUrlKnown}>
          {conn === 'ready' ? 'Done (hang up)' : conn === 'connecting' ? 'Connecting…' : 'Talk'}
        </button>
      </div>
      {notice && (
        <div className="banner banner-error" role="alert">
          {notice}
        </div>
      )}
      {toolNote && <div className="banner" role="status">{toolNote}</div>}
      {conn === 'ready' && <div className="banner banner-ok" role="status">Live — speak any time; interrupt the assistant by just talking.</div>}
      {interim !== '' && <div className="banner" role="status">…{interim}</div>}
      <div className="voice-log" aria-live="polite">
        {history.map((message, index) => (
          <div
            key={index}
            className={`chat-bubble ${message.role === 'user' ? 'chat-user' : 'chat-assistant'}`}
          >
            {message.content}
          </div>
        ))}
        <div ref={endRef} />
      </div>
    </div>
  );
}
