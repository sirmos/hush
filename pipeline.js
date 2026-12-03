// One CallPipeline per phone call: audio frames in -> per-speaker STT -> Coach -> whispers out.
import { Coach } from './brain.js';

export class CallPipeline {
  /**
   * @param {object} cfg
   * @param {string} cfg.goal        what the user wants from the call
   * @param {Function} cfg.llm       see brain.js
   * @param {Function} cfg.makeStt   ({role, onUtterance}) => {push(buf), close()}
   * @param {Function} cfg.onWhisper async (text) => void  (delivers the whisper to the user)
   */
  constructor({ goal, llm, makeStt, onWhisper, coachOpts = {}, log = console.log }) {
    this.coach = new Coach({ goal, llm, opts: coachOpts });
    this.makeStt = makeStt;
    this.onWhisper = onWhisper;
    this.log = log;
    this.stt = {}; // role -> stt stream
    this.queue = Promise.resolve();
  }

  /** Feed one Twilio media payload (base64 mu-law) for 'user' or 'rep'. */
  media(role, base64Payload) {
    if (!this.stt[role]) {
      this.stt[role] = this.makeStt({ role, onUtterance: (text) => this.#turn(role, text) });
    }
    this.stt[role].push(Buffer.from(base64Payload, 'base64'));
  }

  #turn(role, text) {
    this.log(`  [${role}] ${text}`);
    // handle turns strictly one at a time, in order
    this.queue = this.queue
      .then(async () => {
        const t0 = Date.now();
        const out = await this.coach.onTurn({ speaker: role, text });
        const ms = Date.now() - t0; // how long the brain took to decide
        if (out?.whisper) {
          this.log(`  >>> WHISPER: ${out.whisper}  (${out.reason}) [brain ${ms} ms]`);
          await this.onWhisper(out.whisper);
        } else if (out?.skipped) {
          this.log(`  (whisper suppressed: ${out.skipped})`);
        }
      })
      .catch((e) => this.log('pipeline error:', e.message));
  }

  /** Call when the call ends. Returns the SMS summary text. */
  async end() {
    await Promise.all(Object.values(this.stt).map((s) => s.close()));
    await this.queue;
    return this.coach.summary();
  }
}