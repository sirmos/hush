import 'dotenv/config';
import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import twilio from 'twilio';
import { CallPipeline } from './pipeline.js';
import { DeepgramLiveStt } from './deepgram.js';
import { LocalTurnStt } from './stt.js';
import { groqTranscribe } from './groq.js';
import { pickLlm } from './providers.js';

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_NUMBER,
  TARGET_NUMBER,
  USER_NUMBER, // YOUR phone: Hush calls it when you open /call-me
  CALL_ME_KEY, // any secret string; protects /call-me
  PUBLIC_URL, // ngrok host only, e.g. abc123.ngrok-free.dev
  HUSH_GOAL = 'Get a clear answer and a reference number for my request.',
  PORT = 3000,
} = process.env;

const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
const { VoiceResponse } = twilio.twiml;

const MAX_CALL_SECONDS = 180;
const rooms = new Map(); // room -> { userSid }
const pipelines = new Map(); // room -> CallPipeline

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use((req, _res, next) => {
  console.log(`HTTP ${req.method} ${req.path}`);
  next();
});

app.post('/stream-status', (req, res) => {
  console.log('STREAM STATUS', req.body.StreamEvent, req.body.StreamError || '');
  res.sendStatus(200);
});

function startStream(twiml, room, role) {
  const stream = twiml.start().stream({
    url: `wss://${PUBLIC_URL}/media`,
    track: 'inbound_track', // only what THIS leg's person says
    statusCallback: `https://${PUBLIC_URL}/stream-status`,
    statusCallbackMethod: 'POST',
  });
  stream.parameter({ name: 'room', value: room });
  stream.parameter({ name: 'role', value: role });
}

function dialTarget(room) {
  if (!TARGET_NUMBER) return console.log('no TARGET_NUMBER set: skipping the rep call');
  client.calls
    .create({
      to: TARGET_NUMBER,
      from: TWILIO_NUMBER,
      url: `https://${PUBLIC_URL}/voice/target?room=${room}`,
    })
    .then((c) => console.log('target call created', c.sid, 'to', TARGET_NUMBER, 'from', TWILIO_NUMBER))
    .catch((e) => console.error('target call failed:', e.message));
}

function userTwiml(room) {
  const twiml = new VoiceResponse();
  twiml.say('Hush is connecting you. An AI assistant will listen and take notes.');
  startStream(twiml, room, 'user');
  twiml
    .dial({ timeLimit: MAX_CALL_SECONDS })
    .conference({ startConferenceOnEnter: true, endConferenceOnExit: true, beep: 'false' }, room);
  return twiml.toString();
}

// 1a) User dials the Hush number (costs the user an international call)
app.post('/voice/incoming', (req, res) => {
  const room = `hush-${req.body.CallSid}`;
  rooms.set(room, { userSid: req.body.CallSid });
  dialTarget(room);
  res.type('text/xml').send(userTwiml(room));
});

// 1b) Hush calls the user instead: open https://<host>/call-me?key=<CALL_ME_KEY>
app.get('/call-me', async (req, res) => {
  if (!CALL_ME_KEY || req.query.key !== CALL_ME_KEY) return res.status(403).send('forbidden');
  const room = `hush-${Date.now()}`;
  try {
    await client.calls.create({
      to: USER_NUMBER,
      from: TWILIO_NUMBER,
      url: `https://${PUBLIC_URL}/voice/user?room=${room}`,
    });
    res.send(`Calling ${USER_NUMBER} ... answer it.`);
  } catch (e) {
    console.error('call-me failed:', e.message);
    res.status(500).send(e.message);
  }
});

// The user answered Hush's call: connect them, then ring the rep
app.post('/voice/user', (req, res) => {
  const room = req.query.room;
  rooms.set(room, { userSid: req.body.CallSid });
  dialTarget(room);
  res.type('text/xml').send(userTwiml(room));
});

// 2) Hush's outbound call to the other party
app.post('/voice/target', (req, res) => {
  const room = req.query.room;
  const twiml = new VoiceResponse();
  twiml.say('This call is being assisted by an A I note taker.');
  startStream(twiml, room, 'rep');
  twiml
    .dial({ timeLimit: MAX_CALL_SECONDS })
    .conference({ startConferenceOnEnter: true, endConferenceOnExit: true, beep: 'false' }, room);
  res.type('text/xml').send(twiml.toString());
});

// 3) Whisper, Option A: put ONLY the user on hold with a <Say>
app.all('/hold', (req, res) => {
  const twiml = new VoiceResponse();
  twiml.say({ voice: 'Polly.Joanna' }, String(req.query.text || ''));
  twiml.pause({ length: 10 });
  res.type('text/xml').send(twiml.toString());
});

async function whisper(room, text) {
  const info = rooms.get(room);
  if (!info) throw new Error('no such room');
  const [conf] = await client.conferences.list({ friendlyName: room, status: 'in-progress', limit: 1 });
  if (!conf) throw new Error('conference not in progress');

  const participant = client.conferences(conf.sid).participants(info.userSid);
  await participant.update({
    hold: true,
    holdUrl: `https://${PUBLIC_URL}/hold?text=${encodeURIComponent(text)}`,
    holdMethod: 'POST',
  });
  const ms = 1500 + text.length * 70; // rough speaking time
  setTimeout(() => participant.update({ hold: false }).catch(console.error), ms);
  return ms;
}

// manual test: curl -X POST localhost:3000/whisper -d "text=Ask for a reference number"
app.post('/whisper', async (req, res) => {
  try {
    const room = [...rooms.keys()].at(-1);
    if (!room) return res.status(404).send('no active room');
    const ms = await whisper(room, req.body.text || 'Test whisper. Ask for a reference number.');
    res.send(`whispering for ~${ms}ms`);
  } catch (e) {
    console.error(e);
    res.status(500).send(e.message);
  }
});

// ---- the brain: one pipeline per call ----
function getPipeline(room) {
  if (pipelines.has(room)) return pipelines.get(room);
  // Brain: Groq model chain, then Anthropic if that key exists, else the rule-based mock.
  const { llm, name: llmName } = pickLlm();

  // Ears: Deepgram streaming if DEEPGRAM_API_KEY, else Groq Whisper per finished turn.
  const useDeepgram = Boolean(process.env.DEEPGRAM_API_KEY);
  if (!useDeepgram && !process.env.GROQ_API_KEY) console.error('No DEEPGRAM_API_KEY or GROQ_API_KEY: speech-to-text will fail');
  const transcribe = !useDeepgram && process.env.GROQ_API_KEY ? groqTranscribe() : null;
  console.log(`pipeline for ${room}: llm=${llmName} stt=${useDeepgram ? 'deepgram' : transcribe ? 'groq-whisper' : 'NONE'}`);

  const p = new CallPipeline({
    goal: HUSH_GOAL,
    llm,
    makeStt: ({ role, onUtterance }) =>
      useDeepgram ? new DeepgramLiveStt({ onUtterance }) : new LocalTurnStt({ transcribe, onUtterance }),
    onWhisper: (text) => whisper(room, text).catch((e) => console.error('whisper failed:', e.message)),
  });
  pipelines.set(room, p);
  return p;
}

async function finishCall(room) {
  const p = pipelines.get(room);
  if (!p) return;
  pipelines.delete(room);
  const summary = await p.end();
  console.log('SUMMARY:', summary);
  try {
    await client.messages.create({ to: USER_NUMBER, from: TWILIO_NUMBER, body: summary });
    console.log('summary SMS sent');
  } catch (e) {
    console.error('summary SMS failed (expected on trial):', e.message);
  }
}

// 4) Media Streams receiver: Twilio audio -> pipeline
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/media' });
wss.on('connection', (ws) => {
  console.log('WS connected');
  let room = null;
  let role = null;
  let frames = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.event === 'start') {
      room = msg.start.customParameters?.room;
      role = msg.start.customParameters?.role;
      console.log(`stream START role=${role} room=${room}`);
      if (room) getPipeline(room);
    } else if (msg.event === 'media' && room) {
      frames++;
      if (frames % 500 === 0) console.log(`[${role}] ~${frames / 50}s of audio`);
      pipelines.get(room)?.media(role, msg.media.payload);
    } else if (msg.event === 'stop') {
      console.log(`stream STOP role=${role}`);
      if (role === 'user' && room) finishCall(room).catch((e) => console.error('finishCall:', e.message));
    }
  });
});

server.listen(PORT, () => console.log(`Hush on :${PORT}`));