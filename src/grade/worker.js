// Runs the grading off the main thread (a few seconds of number crunching).
import { gradeTake, songTuning } from './grade.js';

self.onmessage = (e) => {
  try {
    const { tuningPieces, ...input } = e.data;
    // (worked out once per song: the page hands it back next time)
    if (tuningPieces) input.tuning = songTuning(tuningPieces, input.rate);
    self.postMessage({ result: gradeTake(input) });
  } catch (err) {
    self.postMessage({ error: String(err?.message || err) });
  }
};
