import crypto from 'node:crypto';
import Fastify from 'fastify';
import fastifyFormBody from '@fastify/formbody';
import fastifyWebSocket from '@fastify/websocket';
import WebSocket from 'ws';

/* -------------------------------------------------------------------------- *
 * Configuration
 * -------------------------------------------------------------------------- */

// Replit and most hosts inject environment variables directly. A local .env
// file is still supported, and never overrides values that are already set.
try {
  process.loadEnvFile();
} catch {
  // No .env file present.
}

const {
  OPENAI_API_KEY,
  OPENAI_BASE_URL = 'https://api.openai.com/v1',
  OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime',
  OPENAI_REALTIME_MODEL = 'gpt-realtime-2.1-mini',
  OPENAI_TRANSCRIPTION_MODEL = 'gpt-transcribe',
  OPENAI_EXTRACTION_MODEL = 'gpt-6-luna',
  OPENAI_VOICE = 'marin',
  BUSINESS_NAME = "Bart's Automotive",
  PORT = 5050,
  WEBHOOK_URL = '',
  PUBLIC_BASE_URL = '',
  TWILIO_AUTH_TOKEN = '',
  TWILIO_VALIDATE_SIGNATURE = 'false',
} = process.env;

if (!OPENAI_API_KEY) {
  console.error('Missing OPENAI_API_KEY. Set it in .env or in your hosting environment.');
  process.exit(1);
}

const PORT_NUMBER = Number.parseInt(PORT, 10) || 5050;
const MAX_PENDING_AUDIO_CHUNKS = 500;
const SESSION_READY_TIMEOUT_MS = 8_000;

const SYSTEM_MESSAGE = `You are a warm, professional phone receptionist for ${BUSINESS_NAME}, an auto repair shop.
Your goal is to collect three things from the caller:
1. Their name.
2. When they are available to bring the vehicle in.
3. The vehicle and the service or work they need.

Ask one question at a time and keep every reply short enough to say on a phone call. Use natural spoken language: no lists, no markdown, and no stage directions. Never invent prices, availability, or appointment confirmations; tell the caller the shop will confirm the details. If the caller gives several details at once, do not re-ask them. If a detail is unclear, ask one brief follow-up. Before ending the call, repeat the name, availability, and requested service back to the caller.`;

const LOG_EVENT_TYPES = new Set([
  'session.created',
  'session.updated',
  'input_audio_buffer.speech_started',
  'input_audio_buffer.speech_stopped',
  'input_audio_buffer.committed',
  'conversation.item.input_audio_transcription.completed',
  'response.done',
  'error',
]);

const CUSTOMER_DETAILS_SCHEMA = {
  type: 'object',
  properties: {
    customerName: {
      type: 'string',
      description: 'Caller name exactly as stated, or an empty string if not provided.',
    },
    customerAvailability: {
      type: 'string',
      description: 'When the caller can bring the vehicle in, or an empty string if not provided.',
    },
    serviceRequested: {
      type: 'string',
      description: 'Vehicle, service, or repair work requested, or an empty string if not provided.',
    },
    specialNotes: {
      type: 'string',
      description: 'Any other useful details, or an empty string if none.',
    },
  },
  required: ['customerName', 'customerAvailability', 'serviceRequested', 'specialNotes'],
  additionalProperties: false,
};

const EXTRACTION_INSTRUCTIONS = `You extract front-desk intake details from a transcript of a phone call to an auto repair shop.
Use only information the caller actually provided. Never guess names, dates, vehicles, or services.
Return an empty string for any field that was not provided.`;

/* -------------------------------------------------------------------------- *
 * Logging
 * -------------------------------------------------------------------------- */

const log = {
  debug: (...args) => console.debug(...args),
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
};

/* -------------------------------------------------------------------------- *
 * Server setup
 * -------------------------------------------------------------------------- */

const fastify = Fastify({ trustProxy: true });
await fastify.register(fastifyFormBody);
await fastify.register(fastifyWebSocket);

const sessions = new Map();

/* -------------------------------------------------------------------------- *
 * HTTP routes
 * -------------------------------------------------------------------------- */

fastify.get('/', async () => ({
  status: 'ok',
  service: 'twilio-openai-realtime-media-stream',
  model: OPENAI_REALTIME_MODEL,
  activeCalls: sessions.size,
  uptimeSeconds: Math.round(process.uptime()),
}));

// Twilio posts to this webhook when a call arrives. GET also works so you can
// preview the generated TwiML in a browser.
fastify.all('/incoming-call', async (request, reply) => {
  if (TWILIO_VALIDATE_SIGNATURE === 'true' && !isValidTwilioRequest(request)) {
    log.warn('Rejected /incoming-call request with an invalid Twilio signature');
    return reply.code(403).send('Invalid Twilio signature');
  }

  const streamUrl = `${toWebSocketBaseUrl(getBaseUrl(request))}/media-stream`;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">Thanks for calling ${escapeXml(BUSINESS_NAME)}. How can I help you today?</Say>
  <Connect>
    <Stream url="${escapeXml(streamUrl)}" />
  </Connect>
</Response>`;

  log.info({ streamUrl }, 'Incoming call');
  return reply.type('text/xml; charset=utf-8').send(twiml);
});

/* -------------------------------------------------------------------------- *
 * Twilio Media Streams <-> OpenAI Realtime proxy
 * -------------------------------------------------------------------------- */

fastify.register(async (instance) => {
  instance.get('/media-stream', { websocket: true }, (twilioSocket, request) => {
    const session = {
      id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      callSid: null,
      streamSid: null,
      transcript: [],
      pendingAudio: [],
      openAiReady: false,
      finalized: false,
    };
    sessions.set(session.id, session);

    log.info({ sessionId: session.id }, 'Twilio media stream connected');

    const openAiWs = new WebSocket(
      `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(OPENAI_REALTIME_MODEL)}`,
      { headers: { Authorization: `Bearer ${OPENAI_API_KEY}` } },
    );

    const assistantDeltas = new Map();
    const recordedResponses = new Set();

    const sessionReadyTimeout = setTimeout(() => {
      if (!session.openAiReady && !session.finalized) {
        log.error(
          { sessionId: session.id },
          'OpenAI Realtime session did not become ready; ending the call',
        );
        twilioSocket.close(1011, 'OpenAI session not ready');
      }
    }, SESSION_READY_TIMEOUT_MS);

    const sendToOpenAI = (event) => {
      if (openAiWs.readyState !== WebSocket.OPEN) return false;
      openAiWs.send(JSON.stringify(event));
      return true;
    };

    const sendToTwilio = (event) => {
      if (!session.streamSid || twilioSocket.readyState !== WebSocket.OPEN) return false;
      twilioSocket.send(JSON.stringify(event));
      return true;
    };

    const appendAudio = (payload) => {
      if (!sendToOpenAI({ type: 'input_audio_buffer.append', audio: payload })) {
        session.pendingAudio.push(payload);
        if (session.pendingAudio.length > MAX_PENDING_AUDIO_CHUNKS) session.pendingAudio.shift();
      }
    };

    const flushPendingAudio = () => {
      while (session.pendingAudio.length > 0) {
        const payload = session.pendingAudio[0];
        if (!sendToOpenAI({ type: 'input_audio_buffer.append', audio: payload })) return;
        session.pendingAudio.shift();
      }
    };

    const recordUserTurn = (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      session.transcript.push({ role: 'user', text: trimmed });
      log.info({ sessionId: session.id, text: trimmed }, 'Caller turn');
    };

    const recordAssistantTurn = (text, responseId) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (responseId && recordedResponses.has(responseId)) return;
      if (responseId) recordedResponses.add(responseId);
      session.transcript.push({ role: 'assistant', text: trimmed });
      log.info({ sessionId: session.id, text: trimmed }, 'Assistant turn');
    };

    const finalize = async () => {
      if (session.finalized) return;
      session.finalized = true;
      clearTimeout(sessionReadyTimeout);

      const transcript = session.transcript
        .map((turn) => `${turn.role === 'user' ? 'User' : 'Agent'}: ${turn.text}`)
        .join('\n');

      sessions.delete(session.id);
      log.info(
        { sessionId: session.id, callSid: session.callSid, turns: session.transcript.length },
        'Call finished. Full transcript:\n' + (transcript || '(empty)'),
      );

      if (transcript.trim()) {
        await processTranscriptAndSend(transcript, {
          callSid: session.callSid,
          sessionId: session.id,
        });
      }
    };

    const sessionUpdate = {
      type: 'session.update',
      session: {
        type: 'realtime',
        model: OPENAI_REALTIME_MODEL,
        output_modalities: ['audio'],
        instructions: SYSTEM_MESSAGE,
        audio: {
          input: {
            // Twilio Media Streams carry G.711 μ-law audio at 8 kHz.
            format: { type: 'audio/pcmu' },
            transcription: {
              model: OPENAI_TRANSCRIPTION_MODEL,
              language: 'en',
            },
            turn_detection: {
              type: 'semantic_vad',
              eagerness: 'auto',
              create_response: true,
              interrupt_response: true,
            },
          },
          output: {
            format: { type: 'audio/pcmu' },
            voice: OPENAI_VOICE,
          },
        },
      },
    };

    /* ----------------------------- OpenAI events ---------------------------- */

    openAiWs.on('open', () => {
      log.info({ model: OPENAI_REALTIME_MODEL }, 'Connected to the OpenAI Realtime API');
      sendToOpenAI(sessionUpdate);
    });

    openAiWs.on('message', (raw) => {
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch (error) {
        log.error({ err: error, raw: raw.toString() }, 'Could not parse an OpenAI event');
        return;
      }

      if (LOG_EVENT_TYPES.has(event.type)) {
        log.debug(summarizeOpenAiEvent(event), `OpenAI event: ${event.type}`);
      }

      switch (event.type) {
        case 'session.created':
          log.info({ model: event.session?.model }, 'Realtime session created');
          break;

        case 'session.updated':
          session.openAiReady = true;
          clearTimeout(sessionReadyTimeout);
          flushPendingAudio();
          log.info('Realtime session configured');
          break;

        case 'input_audio_buffer.speech_started':
          // Barge-in: tell Twilio to drop any assistant audio it has not played yet.
          sendToTwilio({ event: 'clear', streamSid: session.streamSid });
          break;

        case 'conversation.item.input_audio_transcription.completed':
          if (typeof event.transcript === 'string') recordUserTurn(event.transcript);
          break;

        case 'response.output_audio.delta':
          if (event.delta) {
            sendToTwilio({
              event: 'media',
              streamSid: session.streamSid,
              media: { payload: event.delta },
            });
          }
          break;

        case 'response.output_audio_transcript.delta': {
          const key = event.response_id ?? event.item_id ?? 'unknown';
          assistantDeltas.set(key, (assistantDeltas.get(key) ?? '') + (event.delta ?? ''));
          break;
        }

        case 'response.output_audio_transcript.done': {
          const key = event.response_id ?? event.item_id ?? 'unknown';
          const text = event.transcript || assistantDeltas.get(key) || '';
          assistantDeltas.delete(key);
          recordAssistantTurn(text, event.response_id ?? key);
          break;
        }

        case 'response.done': {
          // Fallback for sessions that only expose the transcript on response.done.
          const text = extractAssistantTranscript(event.response);
          recordAssistantTurn(text, event.response?.id);

          const status = event.response?.status;
          if (status && status !== 'completed') {
            log.warn(
              { status, details: event.response?.status_details },
              'Realtime response did not complete',
            );
          }
          if (event.response?.usage) {
            log.debug({ usage: event.response.usage }, 'Realtime response usage');
          }
          break;
        }

        case 'error':
          log.error({ error: event.error }, 'OpenAI Realtime API error');
          break;

        default:
          break;
      }
    });

    openAiWs.on('error', (error) => {
      log.error({ err: error }, 'OpenAI Realtime WebSocket error');
    });

    openAiWs.on('close', (code, reason) => {
      log.info(
        { code, reason: reason.toString() },
        'Disconnected from the OpenAI Realtime API',
      );
      // If OpenAI drops while the caller is still connected, end the call instead
      // of leaving the caller listening to silence.
      if (!session.finalized && twilioSocket.readyState === WebSocket.OPEN) {
        twilioSocket.close(1011, 'OpenAI connection closed');
      }
    });

    /* ----------------------------- Twilio events ---------------------------- */

    twilioSocket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch (error) {
        log.error({ err: error }, 'Could not parse a Twilio media message');
        return;
      }

      switch (message.event) {
        case 'connected':
          log.debug('Twilio media stream handshake complete');
          break;

        case 'start':
          session.streamSid = message.start?.streamSid ?? message.streamSid ?? null;
          session.callSid = message.start?.callSid ?? null;
          log.info(
            { callSid: session.callSid, streamSid: session.streamSid },
            'Twilio stream started',
          );
          break;

        case 'media': {
          const payload = message.media?.payload;
          if (!payload) break;
          if (session.openAiReady) {
            appendAudio(payload);
          } else if (session.pendingAudio.length < MAX_PENDING_AUDIO_CHUNKS) {
            // Buffer the first moments of audio until session.update is applied.
            session.pendingAudio.push(payload);
          }
          break;
        }

        case 'stop':
          log.info({ streamSid: session.streamSid }, 'Twilio stream stopped');
          break;

        case 'mark':
        case 'dtmf':
          break;

        default:
          log.debug({ event: message.event }, 'Unhandled Twilio media event');
          break;
      }
    });

    twilioSocket.on('error', (error) => {
      log.error({ err: error }, 'Twilio media WebSocket error');
    });

    twilioSocket.on('close', () => {
      if (openAiWs.readyState === WebSocket.OPEN) {
        openAiWs.close(1000, 'call ended');
      } else if (openAiWs.readyState === WebSocket.CONNECTING) {
        openAiWs.terminate();
      }
      void finalize();
    });
  });
});

/* -------------------------------------------------------------------------- *
 * Post-call extraction and webhook delivery
 * -------------------------------------------------------------------------- */

async function processTranscriptAndSend(transcript, { callSid, sessionId }) {
  try {
    const details = await extractCustomerDetails(transcript);
    await sendToWebhook({
      callSid,
      sessionId,
      receivedAt: new Date().toISOString(),
      ...details,
      transcript,
    });
  } catch (error) {
    log.error({ err: error, callSid, sessionId }, 'Failed to process the call transcript');
  }
}

async function extractCustomerDetails(transcript) {
  const response = await fetch(`${OPENAI_BASE_URL.replace(/\/+$/, '')}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: OPENAI_EXTRACTION_MODEL,
      instructions: EXTRACTION_INSTRUCTIONS,
      input: transcript,
      text: {
        format: {
          type: 'json_schema',
          name: 'customer_details',
          strict: true,
          schema: CUSTOMER_DETAILS_SCHEMA,
        },
      },
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    throw new Error(
      `Responses API returned ${response.status}: ${(await response.text()).slice(0, 500)}`,
    );
  }

  const payload = await response.json();
  if (payload.status && payload.status !== 'completed') {
    throw new Error(
      `Responses API returned status "${payload.status}": ${JSON.stringify(payload.incomplete_details ?? {})}`,
    );
  }

  const text = extractResponseText(payload);
  if (!text) throw new Error('Responses API returned no text output');

  return JSON.parse(text);
}

async function sendToWebhook(payload) {
  if (!WEBHOOK_URL) {
    log.warn('WEBHOOK_URL is not set; skipping webhook delivery');
    log.info({ payload }, 'Extracted call details');
    return;
  }

  const response = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Webhook returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }

  log.info({ status: response.status }, 'Call details delivered to webhook');
}

function extractResponseText(payload) {
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  const chunks = [];
  for (const item of payload.output ?? []) {
    if (item.type !== 'message') continue;
    for (const part of item.content ?? []) {
      if (part.type === 'refusal' && part.refusal) {
        throw new Error(`Model refused the extraction request: ${part.refusal}`);
      }
      if (part.type === 'output_text' && typeof part.text === 'string') chunks.push(part.text);
    }
  }
  return chunks.join('').trim();
}

function extractAssistantTranscript(response) {
  if (!Array.isArray(response?.output)) return '';

  const chunks = [];
  for (const item of response.output) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    for (const part of item.content ?? []) {
      if (part.type === 'output_audio' && part.transcript) chunks.push(part.transcript);
      if (part.type === 'output_text' && part.text) chunks.push(part.text);
    }
  }
  return chunks.join(' ').trim();
}

/* -------------------------------------------------------------------------- *
 * Helpers
 * -------------------------------------------------------------------------- */

function isValidTwilioRequest(request) {
  if (!TWILIO_AUTH_TOKEN) {
    log.warn('TWILIO_VALIDATE_SIGNATURE is on but TWILIO_AUTH_TOKEN is missing');
    return false;
  }

  const signature = request.headers['x-twilio-signature'];
  if (typeof signature !== 'string' || !signature) return false;

  const params = request.body && typeof request.body === 'object' ? request.body : {};
  const signedPayload = Object.keys(params)
    .sort()
    .reduce((accumulator, key) => accumulator + key + params[key], getBaseUrl(request) + request.url);

  const expected = crypto
    .createHmac('sha1', TWILIO_AUTH_TOKEN)
    .update(Buffer.from(signedPayload, 'utf8'))
    .digest('base64');

  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);
  return (
    expectedBuffer.length === signatureBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, signatureBuffer)
  );
}

function getBaseUrl(request) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL.replace(/\/+$/, '');

  // Replit sets these, and its proxy headers are not always present.
  const replitDomains = (process.env.REPLIT_DOMAINS ?? '')
    .split(',')
    .map((domain) => normalizeHost(domain))
    .filter(Boolean);
  if (replitDomains.length > 0) return `https://${replitDomains[0]}`;
  if (process.env.REPLIT_DEV_DOMAIN) {
    return `https://${normalizeHost(process.env.REPLIT_DEV_DOMAIN)}`;
  }

  const forwardedProto = request.headers['x-forwarded-proto'];
  const protocol =
    (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(',')[0]?.trim() ||
    (request.protocol === 'https' ? 'https' : 'http');

  const forwardedHost = request.headers['x-forwarded-host'];
  const host =
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)?.split(',')[0]?.trim() ||
    request.headers.host ||
    `localhost:${PORT_NUMBER}`;

  return `${protocol}://${host}`;
}

function toWebSocketBaseUrl(baseUrl) {
  return baseUrl.replace(/^http/i, 'ws');
}

function normalizeHost(value) {
  return value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function summarizeOpenAiEvent(event) {
  switch (event.type) {
    case 'session.created':
    case 'session.updated':
      return `model=${event.session?.model ?? 'unknown'} voice=${event.session?.audio?.output?.voice ?? 'unknown'}`;
    case 'conversation.item.input_audio_transcription.completed':
      return `transcript=${JSON.stringify(event.transcript ?? '')}`;
    case 'response.done':
      return `status=${event.response?.status ?? 'unknown'}`;
    case 'error':
      return `message=${event.error?.message ?? 'unknown'}`;
    default:
      return '';
  }
}

/* -------------------------------------------------------------------------- *
 * Start listening and shut down cleanly
 * -------------------------------------------------------------------------- */

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    setTimeout(() => process.exit(0), 5_000).unref();
    await fastify.close();
    process.exit(0);
  });
}

try {
  await fastify.listen({ port: PORT_NUMBER, host: '0.0.0.0' });
  log.info(
    { port: PORT_NUMBER, publicBaseUrl: PUBLIC_BASE_URL || 'derived per request' },
    'Server is listening',
  );
} catch (error) {
  log.error(error);
  process.exit(1);
}
