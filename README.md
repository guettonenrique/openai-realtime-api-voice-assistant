# OpenAI Realtime API Voice Assistant

An inbound phone receptionist for a fictional auto shop, **Bart's Automotive**. Twilio Media Streams carry the call audio, and the [OpenAI Realtime API](https://developers.openai.com/api/docs/guides/realtime-conversations) handles speech-to-speech conversation. When the call ends, the transcript is extracted into structured customer details with the [Responses API](https://developers.openai.com/api/docs/guides/structured-outputs) and forwarded to a webhook.

This repo is set up to be imported directly into Replit and tested in a few minutes.

## What changed in this migration

The original project was built against the 2024 preview protocol. This version targets the current GA APIs:

| Area | Before | Now |
| --- | --- | --- |
| Realtime protocol | Preview (`OpenAI-Beta: realtime=v1`, `modalities`, `input_audio_format`) | GA (`session.type: "realtime"`, `output_modalities`, `audio.input/output.format`) |
| Realtime model | `gpt-4o-realtime-preview-2024-10-01` | `gpt-realtime-2.1-mini` (configurable) |
| Audio events | `response.audio.delta` | `response.output_audio.delta` |
| Turn detection | `turn_detection: { type: "server_vad" }` | `semantic_vad` with `interrupt_response` |
| Transcription | `input_audio_transcription.model: "whisper-1"` | `gpt-transcribe` |
| Post-call extraction | Chat Completions + `gpt-4o-2024-08-06` | Responses API + `gpt-6-luna` with strict JSON Schema |
| HTTP client | `node-fetch`, `axios`, `form-data` | Built-in `fetch` |
| Runtime config | `.env` only | Replit secrets, `PORT`, and `0.0.0.0` binding |

It also adds barge-in handling (Twilio `clear` when the caller interrupts), audio buffering until the session is configured, clean call teardown, a session-ready timeout, and optional Twilio signature validation.

## How it works

```mermaid
sequenceDiagram
    participant Caller
    participant Twilio
    participant App as Fastify app
    participant OpenAI as OpenAI Realtime API
    participant Responses as OpenAI Responses API
    participant Webhook

    Caller->>Twilio: Dials the Twilio number
    Twilio->>App: POST /incoming-call
    App-->>Twilio: TwiML with <Connect><Stream url="wss://.../media-stream">
    Twilio->>App: WebSocket /media-stream (G.711 μ-law frames)
    App->>OpenAI: wss://api.openai.com/v1/realtime?model=...
    App->>OpenAI: session.update (audio/pcmu in + out, instructions, semantic VAD)
    Twilio->>App: media events
    App->>OpenAI: input_audio_buffer.append
    OpenAI->>App: response.output_audio.delta
    App->>Twilio: media events (audio back to the caller)
    Twilio->>App: stream stops / socket closes
    App->>Responses: Extract structured details from the transcript
    Responses-->>App: JSON matching the schema
    App->>Webhook: POST the call summary
```

## Prerequisites

- **Node.js 22+** locally, or a Replit account.
- An **OpenAI API key** with access to your chosen Realtime model.
- A **Twilio account** and a voice-capable phone number.
- A public HTTPS URL for Twilio to reach (a Replit Deployment, a Replit dev URL, or a tunnel such as ngrok).

## Run it on Replit

1. Push this repo to GitHub, then in Replit choose **Import from GitHub**.
2. Replit reads `.replit` and `replit.nix`, selects the Node 24 module, and installs the dependencies listed in `package.json`.
3. Open **Secrets** (the padlock in the Tools pane) and add at minimum:

   ```
   OPENAI_API_KEY=sk-...
   ```

   Optionally add `WEBHOOK_URL`, `TWILIO_AUTH_TOKEN`, and any model overrides from the table below.
4. Press **Run**. The console should show `Server is listening`.
5. Open the web preview to verify the health endpoint:

   ```json
   {"status":"ok","service":"twilio-openai-realtime-media-stream","model":"gpt-realtime-2.1-mini","activeCalls":0}
   ```

The app binds to `0.0.0.0` and `$PORT`, which is what Replit expects.

> **Twilio and Replit dev URLs:** Twilio must be able to reach `/incoming-call` and open the `wss://` media stream without a login prompt. If your workspace URL is not publicly reachable, deploy the Repl and use the `*.replit.app` URL, or run a tunnel. You can also set `PUBLIC_BASE_URL` to the exact public URL.

## Configure Twilio

In the Twilio Console, open your phone number and set **A call comes in** to a Webhook:

```
https://YOUR-PUBLIC-HOST/incoming-call
```

with **HTTP POST**. The app answers with TwiML that greets the caller and opens the media stream. You can preview the generated TwiML by opening `https://YOUR-PUBLIC-HOST/incoming-call` in a browser (turn off signature validation to do this).

Call the number and talk to the assistant. When the call ends, the transcript is logged and the extracted details are posted to the webhook.

## Run it locally

```bash
npm install
cp .env.example .env    # add your OPENAI_API_KEY
npm run dev
```

Then expose port `5050` with a tunnel, for example:

```bash
ngrok http 5050
```

and use the generated `https://...ngrok-free.app/incoming-call` URL in Twilio.

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `OPENAI_API_KEY` | Yes | — | OpenAI API key used for Realtime and Responses. |
| `WEBHOOK_URL` | No | empty | POST target for the extracted call details. When empty, the payload is logged. |
| `BUSINESS_NAME` | No | `Bart's Automotive` | Business name used in the greeting and instructions. |
| `PORT` | No | `5050` | HTTP port. Replit sets this automatically in deployments. |
| `OPENAI_REALTIME_MODEL` | No | `gpt-realtime-2.1-mini` | Realtime model. Use `gpt-realtime-2.1` for the larger reasoning model or `gpt-realtime-1.5` for the flagship voice model. |
| `OPENAI_TRANSCRIPTION_MODEL` | No | `gpt-transcribe` | Input transcription model for the call log. |
| `OPENAI_EXTRACTION_MODEL` | No | `gpt-6-luna` | Responses API model for post-call extraction. |
| `OPENAI_VOICE` | No | `marin` | Realtime voice. `marin` and `cedar` are recommended for quality. |
| `PUBLIC_BASE_URL` | No | derived | Forces the public base URL used in TwiML and signature checks. Useful behind tunnels or custom proxies. |
| `OPENAI_REALTIME_URL` | No | `wss://api.openai.com/v1/realtime` | Override for a gateway/proxy. |
| `OPENAI_BASE_URL` | No | `https://api.openai.com/v1` | Override for a gateway/proxy. |
| `TWILIO_AUTH_TOKEN` | No | empty | Required only when signature validation is enabled. |
| `TWILIO_VALIDATE_SIGNATURE` | No | `false` | Set to `true` to reject requests whose `X-Twilio-Signature` does not match. |

If `PUBLIC_BASE_URL` is not set, the app derives the URL from `REPLIT_DOMAINS`, `REPLIT_DEV_DOMAIN`, or the proxy/host headers.

## Webhook payload

```json
{
  "callSid": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "sessionId": "call_1765050000000_a1b2c3",
  "receivedAt": "2026-12-06T23:00:00.000Z",
  "customerName": "Dana",
  "customerAvailability": "Tuesday morning",
  "serviceRequested": "Brake service on a 2019 Honda Civic",
  "specialNotes": "Prefers a call back before noon",
  "transcript": "User: Hi, this is Dana...\nAgent: ..."
}
```

The extraction schema lives in `CUSTOMER_DETAILS_SCHEMA` in [index.js](./index.js). Add fields there if your downstream automation needs more.

## Troubleshooting

- **The caller hears silence.** Check the console for `Realtime session configured`. If it never appears, the `session.update` was rejected. Confirm that your API key has access to `OPENAI_REALTIME_MODEL`. The app ends the call after 8 seconds if the session never becomes ready.
- **Twilio returns an error or the webhook is never hit.** Confirm the URL is public and uses HTTPS. On Replit, use a deployment URL or set `PUBLIC_BASE_URL` to the exact public host.
- **`Invalid Twilio signature` (403).** `TWILIO_AUTH_TOKEN` must match the account, and the computed URL must exactly match the URL configured in Twilio. Set `PUBLIC_BASE_URL` instead of relying on proxy headers, or disable validation for a quick test.
- **No webhook delivery.** The console logs `WEBHOOK_URL is not set; skipping webhook delivery` and prints the extracted payload. Add `WEBHOOK_URL` to enable delivery.
- **`Missing OPENAI_API_KEY`.** Add the secret in Replit, or create a local `.env` from `.env.example`.

## Production notes

- Keep `OPENAI_API_KEY` server-side. Never send it to a browser or embed it in TwiML.
- Turn on `TWILIO_VALIDATE_SIGNATURE` and set `TWILIO_AUTH_TOKEN` when the endpoint is public.
- Transcripts contain personal data. Store and forward only what you need, and apply your own retention policy.
- The extraction prompt treats caller speech as untrusted input. Keep business rules validated after extraction rather than trusting the model output blindly.
- A Realtime session is limited to 60 minutes. For long calls, handle reconnects or hand off to a new session.
- This remains a demo: add authentication on internal endpoints, rate limiting, and structured error reporting before production use.

## Project structure

```
.
├── index.js          # Fastify server, Twilio proxy, extraction, webhook delivery
├── package.json      # Node 22+, Fastify 5, ws
├── replit.nix        # Nix system packages (none required)
├── .replit           # Replit run command and deployment config
├── .env.example      # Local environment template
└── README.md
```
