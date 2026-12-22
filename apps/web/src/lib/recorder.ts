/**
 * @file The browser's microphone, as one recording. Imported only when the
 * mic is pressed, so no page pays for it up front.
 */

/** Opus in WebM where the browser has it, AAC in MP4 for Safari. */
const TYPES = ['audio/webm;codecs=opus', 'audio/mp4'];

/** A recording in progress. Both ends release the microphone. */
export type Recorder = {
  /** Ends it and answers what was said. */
  stop: () => Promise<Blob>;
  /** Ends it and keeps nothing. */
  cancel: () => void;
};

/**
 * Asks for the microphone and starts recording, mono at 48 kb/s. Rejects as
 * `getUserMedia` does: `NotAllowedError` when access is off, `NotFoundError`
 * when there is no microphone.
 */
export async function startRecorder(): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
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
  recorder.start();

  const end = () =>
    new Promise<void>((resolve) => {
      if (recorder.state === 'inactive') return resolve();
      recorder.onstop = () => resolve();
      recorder.stop();
    }).finally(release);

  return {
    stop: async () => {
      await end();
      return new Blob(chunks, { type: recorder.mimeType });
    },
    cancel: () => {
      recorder.ondataavailable = null;
      void end();
    },
  };
}
