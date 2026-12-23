/**
 * @file The browser's microphone, as one recording. Imported only when the
 * mic is pressed, so no page pays for it up front.
 */

import { WAVE_BAR_MS } from '@synapsedesk/client-logic';

/** Opus in WebM where the browser has it, AAC in MP4 for Safari. */
const TYPES = ['audio/webm;codecs=opus', 'audio/mp4'];

/** A recording in progress. Both ends release the microphone. */
export type Recorder = {
  /** Ends it and answers what was said; empty when nothing was recorded. */
  stop: () => Promise<Blob>;
  /** Ends it and keeps nothing. */
  cancel: () => void;
  /** The loudest peak of the last {@link WAVE_BAR_MS}, in dBFS, for the wave. */
  level: () => number;
};

/**
 * Asks for the microphone and starts recording, mono at 48 kb/s. Rejects as
 * `getUserMedia` does: `NotAllowedError` when access is off, `NotFoundError`
 * when there is no microphone.
 *
 * `onLost` is called when the microphone goes while recording: unplugged, or
 * access taken back. What was recorded until then is still {@link Recorder.stop}'s.
 */
export async function startRecorder(onLost: () => void): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const meter = peakMeter(stream);
  const release = () => {
    // Stopping a track ourselves fires no `ended`.
    for (const track of stream.getTracks()) track.stop();
    meter.close();
  };

  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      mimeType: TYPES.find((type) => MediaRecorder.isTypeSupported(type)),
      audioBitsPerSecond: 48_000,
    });
  } catch (error) {
    release();
    throw error;
  }
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  // A lost microphone stops the recorder by itself, its last chunk still to
  // come: `stop` is what says everything is in.
  const stopped = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
  });
  for (const track of stream.getTracks()) track.onended = onLost;
  recorder.start();

  const end = () => {
    if (recorder.state !== 'inactive') recorder.stop();
    return stopped.finally(release);
  };

  return {
    stop: async () => {
      await end();
      return new Blob(chunks, { type: recorder.mimeType });
    },
    cancel: () => {
      recorder.ondataavailable = null;
      void end();
    },
    level: meter.level,
  };
}

/**
 * Reads the loudest peak of the stream's last {@link WAVE_BAR_MS}, in dBFS.
 * Only the wave needs it, so nothing here fails a recording: without it, the
 * level is silence.
 */
function peakMeter(stream: MediaStream): {
  level: () => number;
  close: () => void;
} {
  let context: AudioContext | undefined;
  const silent = (error: unknown) =>
    console.warn('This recording has no wave', error);
  const close = () => {
    context?.close().catch(silent);
  };
  try {
    context = new AudioContext();
    const node = context.createAnalyser();
    const span = Math.ceil((context.sampleRate * WAVE_BAR_MS) / 1000);
    // The node keeps a power of two of samples; only the last `span` count.
    node.fftSize = 2 ** Math.ceil(Math.log2(span));
    context.createMediaStreamSource(stream).connect(node);
    // Browsers may start one suspended; it hears silence until it runs.
    if (context.state === 'suspended') context.resume().catch(silent);
    const samples = new Float32Array(node.fftSize);
    return {
      close,
      level: () => {
        node.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples.subarray(-span)) {
          peak = Math.max(peak, Math.abs(sample));
        }
        return 20 * Math.log10(peak);
      },
    };
  } catch (error) {
    silent(error);
    close();
    return { level: () => -Infinity, close: () => undefined };
  }
}
