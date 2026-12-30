/**
 * Mic capture for the voice session: base64 PCM 16 kHz mono 16-bit chunks
 * (the exact frame format the voice proxy's `speech` frames carry).
 *
 * Why not expo-av / expo-audio: neither can stream live PCM on Expo SDK 52 —
 * expo-av records to a file (no chunk callbacks) and expo-audio 0.4 exposes
 * sample listeners only on PLAYBACK, not recording (the recorder side lands
 * in a later expo version; migrate then). react-native-live-audio-stream
 * does exactly this: mic → periodic base64 PCM16 buffers, native-resampled
 * to the configured sample rate. It is a native module: `npx expo prebuild` /
 * a dev client is required (see app/README.md), Expo Go won't run it.
 */

import AudioRecord from 'react-native-live-audio-stream';

/** Proxy `speech` frame cadence: ~100 ms = 1600 samples × 2 bytes. */
export const FRAME_BYTES = 1600 * 2;

export interface MicCapture {
  start: () => void;
  stop: () => void;
}

/**
 * Prepare one capture session. `onFrame` receives base64 PCM16 (16 kHz
 * mono) chunks; it must NOT send them itself (the caller wires that to the
 * session) and should be cheap — the native layer calls back every ~100 ms.
 */
export function createMicCapture(onFrame: (audioBase64: string) => void): MicCapture {
  AudioRecord.init({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 16,
    // ~100 ms of PCM — matches the proxy's expected frame cadence.
    bufferSize: FRAME_BYTES,
    // The lib still writes a WAV scratch file (required by its API);
    // overwritten per session and never read back by this app.
    wavFile: 'voice-scratch.wav',
  });
  // The lib's `on(event, cb)` removes all previous 'data' listeners before
  // registering this one — which is exactly the per-session teardown we
  // need (no stale listeners across sessions). Its return is untyped void.
  AudioRecord.on('data', (data) => {
    onFrame(data);
  });
  return {
    start: () => AudioRecord.start(),
    stop: () => AudioRecord.stop(),
  };
}
