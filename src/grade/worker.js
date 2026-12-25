// Runs the grading off the main thread (a few seconds of number crunching).
import { gradeTake, songTuning } from './grade.js';
import { songInTake } from './leak.js';

self.onmessage = (e) => {
  try {
    const { tuningPieces, out, ...input } = e.data;
    // (worked out once per song: the page hands it back next time)
    if (tuningPieces) input.tuning = songTuning(tuningPieces, input.rate);
    const leak = out && songInTake(input.take, out, input.rate); // the song, recorded along with you
    // (no notes: a take that's only kept, not graded)
    self.postMessage({ result: input.notes ? { ...gradeTake(input), leak } : { leak } });
  } catch (err) {
    self.postMessage({ error: String(err?.message || err) });
  }
};
