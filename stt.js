// Provider-agnostic speech-to-text: detect each finished turn locally, then send
// that turn's audio to ANY function transcribe(pcmInt16) -> Promise<string>.
// (For lowest latency use deepgram.js instead, which streams and endpoints server-side.)
import { TurnDetector } from './turns.js';

export class LocalTurnStt {
  constructor({ transcribe, onUtterance, detector = {} }) {
    this.pending = Promise.resolve();
    this.det = new TurnDetector({
      ...detector,
      onTurn: (turn) => {
        // transcribe turns one at a time so they come out in order
        this.pending = this.pending
          .then(async () => {
            const text = (await transcribe(turn.pcm)) || '';
            if (text.trim()) onUtterance(text.trim());
          })
          .catch((e) => console.error('transcribe failed:', e.message));
      },
    });
  }

  push(mulawBuf) {
    this.det.push(mulawBuf);
  }

  async close() {
    this.det.flush();
    await this.pending;
  }
}