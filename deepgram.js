// Streaming speech-to-text via Deepgram. It accepts Twilio's raw 8 kHz mu-law directly
// (no decoding needed) and does end-of-speech detection on its side ("speech_final").
// Needs DEEPGRAM_API_KEY. NOT tested against the live service yet.
import WebSocket from 'ws';

export class DeepgramLiveStt {
  constructor({ apiKey = process.env.DEEPGRAM_API_KEY, onUtterance, model = process.env.DEEPGRAM_MODEL }) {
    if (!apiKey) throw new Error('DEEPGRAM_API_KEY is not set');
    this.onUtterance = onUtterance;
    this.parts = [];
    this.queue = [];
    this.open = false;

    const params = {
      encoding: 'mulaw',
      sample_rate: '8000',
      channels: '1',
      punctuate: 'true',
      smart_format: 'true',
      interim_results: 'false',
      endpointing: '400', // ms of silence before a turn is final
    };
    if (model) params.model = model;
    this.ws = new WebSocket('wss://api.deepgram.com/v1/listen?' + new URLSearchParams(params), {
      headers: { Authorization: `Token ${apiKey}` },
    });

    this.ws.on('open', () => {
      this.open = true;
      for (const b of this.queue) this.ws.send(b);
      this.queue = [];
    });
    this.ws.on('message', (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.type !== 'Results') return;
      const text = m.channel?.alternatives?.[0]?.transcript || '';
      if (m.is_final && text) this.parts.push(text);
      if (m.speech_final) this.#flush();
    });
    this.ws.on('error', (e) => console.error('deepgram error:', e.message));
  }

  #flush() {
    const text = this.parts.join(' ').trim();
    this.parts = [];
    if (text) this.onUtterance(text);
  }

  push(mulawBuf) {
    if (this.open) this.ws.send(mulawBuf);
    else this.queue.push(mulawBuf);
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'CloseStream' }));
      await new Promise((res) => {
        const t = setTimeout(res, 2000);
        this.ws.once('close', () => {
          clearTimeout(t);
          res();
        });
      });
    }
    this.#flush();
  }
}