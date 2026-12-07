/*
 * Voice Prompt Capture for Card Render Mode using ElevenLabs Scribe v2 Realtime
 * (half-duplex streaming WebSocket with immediate local buffering).
 *
 * Adapted from docs/10-half-duplex-example.html:
 *   - Recording begins immediately at t = 1000 ms into an in-memory ReadableStream queue
 *     even before the single-use token REST call or WebSocket handshake completes.
 *   - Once connected, buffered 16 kHz mono PCM16 chunks drain immediately and live audio
 *     continues streaming half-duplex while the user holds the Render button.
 *   - Holding back one chunk lets us attach `commit: true` directly to the final audio chunk
 *     the instant the user removes their hand, minimizing Stop -> Transcript latency.
 */

const SAMPLE_RATE = 16000;
const PCM_BUFFER_FRAMES = 2048; // 128 ms per chunk at 16 kHz
const ELEVENLABS_API = "api.elevenlabs.io";
const ELEVENLABS_KEY_STORAGE = "schema.elevenlabs_api_key";
/** Hard-coded ISO-639-1 language code for ElevenLabs Scribe v2 Realtime speech detection. */
const SPEECH_LANGUAGE_CODE = "en";

export function getDevElevenLabsKey(): string {
  return typeof __DEV_ELEVENLABS_API_KEY__ === "string" ? __DEV_ELEVENLABS_API_KEY__.trim() : "";
}

export function loadSavedElevenLabsKey(): string {
  try {
    return localStorage.getItem(ELEVENLABS_KEY_STORAGE)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function saveElevenLabsKey(key: string): void {
  const trimmed = key.trim();
  try {
    if (trimmed) localStorage.setItem(ELEVENLABS_KEY_STORAGE, trimmed);
    else localStorage.removeItem(ELEVENLABS_KEY_STORAGE);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Convert mono Float32 samples (at `sourceRate`) into 16 kHz mono signed 16-bit little-endian PCM. */
function float32To16kPcm16(samples: Float32Array, sourceRate: number): Uint8Array {
  if (sourceRate === SAMPLE_RATE) {
    const pcm16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[i]));
      pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return new Uint8Array(pcm16.buffer);
  }

  // Linear resample to 16 kHz if the browser/OS ignored the requested AudioContext sampleRate.
  const ratio = sourceRate / SAMPLE_RATE;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const pcm16 = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)];
    const s1 = samples[Math.min(idx + 1, samples.length - 1)];
    const s = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, s));
    pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return new Uint8Array(pcm16.buffer);
}

function createPushStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (chunk: Uint8Array) => void;
  close: () => void;
  error: (err: unknown) => void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    stream,
    push(chunk) {
      if (closed) return;
      try {
        controller.enqueue(chunk);
      } catch {
        closed = true;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch {
        // Already closed/errored.
      }
    },
    error(err) {
      if (closed) return;
      closed = true;
      try {
        controller.error(err);
      } catch {
        // Already closed/errored.
      }
    },
  };
}

/**
 * Persistent microphone PCM16 capturer.
 *
 * Pre-warming inside the Start button click satisfies browser AudioContext gesture policies
 * and eliminates getUserMedia startup delay so recording begins at t = 1000 ms with zero lag.
 */
export class MicPcmCapturer {
  private micStream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private muteGain: GainNode | null = null;
  private activeSink: ((chunk: Uint8Array, rms: number) => void) | null = null;
  private warmupPromise: Promise<void> | null = null;

  isReady(): boolean {
    const track = this.micStream?.getAudioTracks()[0];
    return Boolean(track && track.readyState === "live" && this.context && this.context.state !== "closed");
  }

  /** Acquire microphone and initialize a running 16 kHz AudioContext. Safe to call repeatedly. */
  async warmup(): Promise<void> {
    if (this.isReady()) {
      if (this.context?.state === "suspended") await this.context.resume();
      return;
    }
    if (this.warmupPromise) return this.warmupPromise;

    this.warmupPromise = (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone capture is not supported in this browser.");
      }
      this.disposeNodes();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      if (ctx.state === "suspended") await ctx.resume();

      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(PCM_BUFFER_FRAMES, 1, 1);
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;

      processor.onaudioprocess = ({ inputBuffer }) => {
        const sink = this.activeSink;
        if (!sink) return;
        const ch = inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < ch.length; i += 4) sumSq += ch[i] * ch[i];
        const rms = Math.sqrt(sumSq / Math.max(1, ch.length / 4));
        sink(float32To16kPcm16(ch, ctx.sampleRate), rms);
      };

      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(ctx.destination);

      this.micStream = stream;
      this.context = ctx;
      this.source = source;
      this.processor = processor;
      this.muteGain = muteGain;
    })().finally(() => {
      this.warmupPromise = null;
    });

    return this.warmupPromise;
  }

  /**
   * Immediately start forwarding PCM16 chunks to `onChunk`.
   * If already warmed up, capture starts synchronously on the very next audio frame.
   * Otherwise, lazily warms up the mic and begins forwarding as soon as permission resolves.
   */
  attach(
    onChunk: (chunk: Uint8Array, rms: number) => void,
    onError: (err: Error) => void,
  ): () => void {
    let detached = false;
    this.activeSink = onChunk;

    if (!this.isReady()) {
      void this.warmup()
        .then(() => {
          if (!detached && this.activeSink === null) {
            this.activeSink = onChunk;
          }
        })
        .catch((err) => {
          if (!detached) onError(err instanceof Error ? err : new Error(String(err)));
        });
    } else if (this.context?.state === "suspended") {
      void this.context.resume().catch(() => {});
    }

    return () => {
      detached = true;
      if (this.activeSink === onChunk) {
        this.activeSink = null;
      }
    };
  }

  private disposeNodes(): void {
    this.activeSink = null;
    try {
      this.processor?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.source?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.muteGain?.disconnect();
    } catch {
      // ignore
    }
    this.processor = null;
    this.source = null;
    this.muteGain = null;
    const ctx = this.context;
    this.context = null;
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch(() => {});
    }
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
  }

  dispose(): void {
    this.disposeNodes();
  }
}

export type VoiceSessionState = "connecting" | "streaming" | "committing" | "done" | "error" | "aborted";

type TranscribeCallbacks = {
  onState?: (state: VoiceSessionState) => void;
  onPartial?: (text: string) => void;
  onTransmitted?: (bytes: number) => void;
  signal?: AbortSignal;
};

/**
 * Stream raw 16 kHz mono PCM16 chunks to ElevenLabs Scribe v2 Realtime via single-use token + WebSocket.
 * Mirrors `elevenLabsRealtimeTranscribe` in docs/10-half-duplex-example.html.
 */
export async function elevenLabsRealtimeTranscribe(
  apiKey: string,
  audioStream: ReadableStream<Uint8Array>,
  callbacks: TranscribeCallbacks = {},
): Promise<string> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("Missing ElevenLabs API key. Enter and save your ElevenLabs key in the top toolbar.");
  }
  const { onState, onPartial, onTransmitted, signal } = callbacks;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  onState?.("connecting");
  const tokenResp = await fetch(`https://${ELEVENLABS_API}/v1/single-use-token/realtime_scribe`, {
    method: "POST",
    headers: { "xi-api-key": key },
    signal,
  });
  if (!tokenResp.ok) {
    const body = await tokenResp.text().catch(() => "");
    throw new Error(`ElevenLabs token failed (${tokenResp.status}): ${body.slice(0, 180) || tokenResp.statusText}`);
  }
  const { token } = (await tokenResp.json()) as { token?: string };
  if (!token) throw new Error("ElevenLabs returned no single-use token.");
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const params = new URLSearchParams({
    model_id: "scribe_v2_realtime",
    language_code: SPEECH_LANGUAGE_CODE,
    audio_format: `pcm_${SAMPLE_RATE}`,
    commit_strategy: "manual",
    token,
  });

  const ws = new WebSocket(`wss://${ELEVENLABS_API}/v1/speech-to-text/realtime?${params}`);

  let markCommitSent!: () => void;
  const result = new Promise<string>((resolve, reject) => {
    const segments: string[] = [];
    let commitSent = false;
    let partial = "";
    const show = () => onPartial?.([...segments, partial].filter(Boolean).join(" "));

    markCommitSent = () => {
      commitSent = true;
    };

    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    ws.onmessage = ({ data }) => {
      let msg: { message_type?: string; text?: string; warning?: string; error?: string };
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      switch (msg.message_type) {
        case "session_started":
          break;
        case "partial_transcript":
          partial = msg.text ?? "";
          show();
          break;
        case "committed_transcript":
          partial = "";
          if (msg.text?.trim()) segments.push(msg.text.trim());
          if (commitSent) {
            resolve(segments.join(" "));
          } else {
            show();
          }
          break;
        default:
          if (msg.message_type === "warning") {
            console.warn("ElevenLabs Scribe warning:", msg.warning);
          } else if (msg.error || msg.message_type?.endsWith("_error")) {
            reject(new Error(`${msg.message_type ?? "stt_error"}: ${msg.error ?? JSON.stringify(msg)}`));
          }
          break;
      }
    };
    ws.onerror = () => reject(new Error("ElevenLabs WebSocket error"));
    ws.onclose = (e) => reject(new Error(`ElevenLabs WebSocket closed before result (${e.code} ${e.reason})`));
  });
  result.catch(() => {}); // Prevent unhandled rejection noise before awaiting below.

  await Promise.race([
    new Promise<void>((resolve) => {
      ws.onopen = () => resolve();
    }),
    result,
  ]);

  const send = (bytes: Uint8Array, commit: boolean) => {
    if (commit) markCommitSent();
    ws.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: bytesToBase64(bytes),
        commit,
        sample_rate: SAMPLE_RATE,
      }),
    );
    onTransmitted?.(bytes.byteLength);
  };

  const reader = audioStream.getReader();
  try {
    onState?.("streaming");
    let held: Uint8Array | null = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (held) send(held, false);
      held = value;
    }
    if (!held) {
      onState?.("done");
      return "";
    }
    onState?.("committing");
    send(held, true);
    const transcript = await result;
    onState?.("done");
    return transcript;
  } finally {
    reader.releaseLock();
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }
}

export type VoiceCaptureHandle = {
  readonly state: VoiceSessionState;
  readonly partialTranscript: string;
  readonly bufferedBytes: number;
  readonly transmittedBytes: number;
  readonly audioLevel: number;
  readonly result: Promise<string>;
  finish(): void;
  abort(): void;
};

/**
 * Start immediate buffered voice recording and concurrent ElevenLabs Scribe v2 Realtime streaming.
 * Audio chunks begin queuing in memory immediately — even before the backend token/socket connects.
 */
export function startVoiceCapture(capturer: MicPcmCapturer, apiKey: string): VoiceCaptureHandle {
  const { stream, push, close, error } = createPushStream();
  const abortController = new AbortController();

  let state: VoiceSessionState = "connecting";
  let partialTranscript = "";
  let bufferedBytes = 0;
  let transmittedBytes = 0;
  let audioLevel = 0;
  let finished = false;
  let aborted = false;

  const detachMic = capturer.attach(
    (chunk, rms) => {
      if (finished || aborted) return;
      bufferedBytes += chunk.byteLength;
      audioLevel = Math.min(1, rms * 6);
      push(chunk);
    },
    (err) => {
      if (finished || aborted) return;
      state = "error";
      error(err);
      abortController.abort(err);
    },
  );

  const result = elevenLabsRealtimeTranscribe(apiKey, stream, {
    signal: abortController.signal,
    onState(next) {
      if (!aborted) state = next;
    },
    onPartial(text) {
      partialTranscript = text;
    },
    onTransmitted(bytes) {
      transmittedBytes += bytes;
    },
  }).catch((err) => {
    if (!aborted) state = "error";
    throw err;
  });
  result.catch(() => {});

  return {
    get state() {
      return state;
    },
    get partialTranscript() {
      return partialTranscript;
    },
    get bufferedBytes() {
      return bufferedBytes;
    },
    get transmittedBytes() {
      return transmittedBytes;
    },
    get audioLevel() {
      return audioLevel;
    },
    result,
    finish() {
      if (finished || aborted) return;
      finished = true;
      audioLevel = 0;
      detachMic();
      if (state === "connecting" || state === "streaming") {
        state = "committing";
      }
      close();
    },
    abort() {
      if (aborted) return;
      aborted = true;
      finished = true;
      audioLevel = 0;
      state = "aborted";
      detachMic();
      abortController.abort();
      close();
    },
  };
}
