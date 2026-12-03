// Energy-based end-of-speech detector. Feed it mu-law frames from ONE speaker.
// It calls onTurn({pcm, durationMs, speechMs}) when that speaker stops talking.
import { mulawDecode, rms } from './audio.js';

function concat(frames) {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Int16Array(total);
  let o = 0;
  for (const f of frames) {
    out.set(f, o);
    o += f.length;
  }
  return out;
}

export class TurnDetector {
  constructor({
    onTurn,
    minRms = 350, // below this is never speech
    noiseMult = 3, // speech must be this many times above the learned noise floor
    startFrames = 3, // consecutive loud frames (~60 ms) to start a turn
    prerollFrames = 5, // keep a little audio from before the turn started
    endSilenceMs = 700, // this much quiet ends the turn
    minSpeechMs = 250, // shorter bursts (coughs, clicks) are ignored
    maxTurnMs = 15000, // force a cut for very long monologues
  }) {
    Object.assign(this, { onTurn, minRms, noiseMult, startFrames, prerollFrames, endSilenceMs, minSpeechMs, maxTurnMs });
    this.floor = 100; // running estimate of background noise level
    this.#reset();
  }

  #reset() {
    this.state = 'idle';
    this.recent = [];
    this.frames = [];
    this.segMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
  }

  /** Push one mu-law frame (Buffer, usually 160 bytes = 20 ms). */
  push(mulawBuf) {
    const pcm = mulawDecode(mulawBuf);
    const ms = pcm.length / 8; // 8 samples per ms at 8 kHz
    const level = rms(pcm);
    const speechy = level > Math.max(this.minRms, this.floor * this.noiseMult);

    if (this.state === 'idle') {
      if (!speechy) this.floor = this.floor * 0.97 + level * 0.03;
      this.recent.push({ pcm, speechy });
      if (this.recent.length > this.prerollFrames + this.startFrames) this.recent.shift();
      const tail = this.recent.slice(-this.startFrames);
      if (tail.length === this.startFrames && tail.every((f) => f.speechy)) {
        this.state = 'speech';
        this.frames = this.recent.map((f) => f.pcm);
        this.segMs = this.frames.reduce((n, f) => n + f.length / 8, 0);
        this.speechMs = this.startFrames * ms;
        this.silenceMs = 0;
        this.recent = [];
      }
      return;
    }

    this.frames.push(pcm);
    this.segMs += ms;
    if (speechy) {
      this.speechMs += ms;
      this.silenceMs = 0;
    } else {
      this.silenceMs += ms;
    }
    if (this.silenceMs >= this.endSilenceMs || this.segMs >= this.maxTurnMs) this.#finish();
  }

  /** Call when the stream ends so a half-finished turn is not lost. */
  flush() {
    if (this.state === 'speech') this.#finish();
  }

  #finish() {
    const keep = this.speechMs >= this.minSpeechMs;
    const turn = { pcm: concat(this.frames), durationMs: this.segMs, speechMs: this.speechMs };
    this.#reset();
    if (keep) this.onTurn(turn);
  }
}