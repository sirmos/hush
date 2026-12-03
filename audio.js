// G.711 mu-law helpers.
// Twilio Media Streams sends 8 kHz, 8-bit mu-law audio, base64-encoded,
// normally 160 bytes (20 ms) per frame.

const BIAS = 0x84;
const DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const t = (((u & 0x0f) << 3) + BIAS) << ((u & 0x70) >> 4);
  DECODE[i] = u & 0x80 ? BIAS - t : t - BIAS;
}

/** Buffer/Uint8Array of mu-law bytes -> Int16Array of 16-bit PCM (8 kHz). */
export function mulawDecode(buf) {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = DECODE[buf[i]];
  return out;
}

/** One 16-bit PCM sample -> one mu-law byte. (Used for tests and TTS later.) */
export function mulawEncodeSample(pcm) {
  const CLIP = 32635;
  const sign = (pcm >> 8) & 0x80;
  if (sign) pcm = -pcm;
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function mulawEncode(int16) {
  const out = Buffer.alloc(int16.length);
  for (let i = 0; i < int16.length; i++) out[i] = mulawEncodeSample(int16[i]);
  return out;
}

/** Root-mean-square level of a PCM frame (int16 units). Speech is typically 1000+, phone noise < 300. */
export function rms(int16) {
  if (!int16.length) return 0;
  let sum = 0;
  for (let i = 0; i < int16.length; i++) sum += int16[i] * int16[i];
  return Math.sqrt(sum / int16.length);
}

/** Wrap 16-bit mono PCM in a WAV container (for REST speech-to-text APIs or debugging). */
export function pcm16ToWav(int16, sampleRate = 8000) {
  const data = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}