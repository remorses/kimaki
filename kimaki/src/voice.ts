// Voice messages (spec 9.4, 16): transcription with a forced tool call that
// also returns the route, so a voice message becomes the same Route as text.
//
//   audio ─▶ OpenAI gpt-audio (OGG/M4A converted to WAV) or Gemini (raw audio)
//        ─▶ tool call { transcription, route, agent? } ─▶ parseVoiceMessage ─▶ Route
//
// Order: OpenAI (bot_api_keys, then OPENAI_API_KEY), the ChatGPT subscription credential
// stored by OpenCode (billed to the plan), Gemini (bot_api_keys, then GEMINI_API_KEY), then the
// free kimaki.dev Whisper endpoint on gateway installs. A failing provider falls through to the
// next one. KIMAKI_WHISPER_URL replaces the whole list with a local Whisper server, so audio
// never reaches a cloud provider. ChatGPT and Whisper have no tool call: the route is always steer.
// Plain fetch, no AI SDK: we parse provider bodies ourselves so transient
// bad responses keep their details and can be retried.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createClient } from '@libsql/client'
import * as errore from 'errore'
import prism from 'prism-media'
import dedent from 'string-dedent'
import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ModalSubmitInteraction,
} from 'discord.js'

import { credentialsFromRow, gatewayUrlsFromEnv } from './credentials.ts'
import type { KimakiDb } from './db.ts'
import { ConfigError, DbError } from './errors.ts'
import { createLogger } from './logger.ts'
import type { Route } from './routes.ts'
import * as schema from './schema.ts'

const logger = createLogger('VOICE')
const execFileAsync = promisify(execFile)

const CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api'
const OPENAI_BASE_URL = 'https://api.openai.com/v1'
const OPENAI_AUDIO_MODEL = 'gpt-audio-1.5'
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const GEMINI_MODEL = 'gemini-flash-latest'
const TOOL_NAME = 'transcriptionResult'
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 500
// When every provider failed transiently, the whole chain runs again after 2s, 4s, 8s... up to 30s.
const ROUND_DELAY_MS = 2_000
const MAX_ROUND_DELAY_MS = 30_000
// Later messages of the conversation wait for the transcription (ingress.ts): cap all providers and retries.
const TRANSCRIPTION_TIMEOUT_MS = 2 * 60_000

// KIMAKI_WHISPER_TIMEOUT (seconds) raises the cap for a slow local Whisper server (CPU only).
function transcriptionTimeoutMs(entries: Transcriber[]) {
  const seconds = Number(process.env['KIMAKI_WHISPER_TIMEOUT'])
  if (!entries.some((entry) => entry.kind === 'local-whisper') || !(seconds > 0)) return TRANSCRIPTION_TIMEOUT_MS
  return seconds * 1000
}

export class TranscriptionError extends errore.createTaggedError({
  name: 'TranscriptionError',
  message: 'Transcription failed: $reason',
}) {}

export class TranscriptionApiError extends errore.createTaggedError({
  name: 'TranscriptionApiError',
  message: 'Transcription API returned $status: $body',
}) {}

export class TranscriptionBlockedError extends errore.createTaggedError({
  name: 'TranscriptionBlockedError',
  message: 'The transcription provider refused the audio ($reason)',
}) {}

export class EmptyTranscriptionError extends errore.createTaggedError({
  name: 'EmptyTranscriptionError',
  message: 'No request was transcribed. Record another voice message with the task to send.',
}) {}

export class NoTranscriptionKeyError extends errore.createTaggedError({
  name: 'NoTranscriptionKeyError',
  message: 'Voice transcription needs ChatGPT signed in to OpenCode, or an OpenAI or Gemini API key. Run /transcription-key, or kimaki bot keys set --openai <key>',
}) {}

type TranscriptionFailure = TranscriptionError | TranscriptionApiError | TranscriptionBlockedError | EmptyTranscriptionError

export type VoiceRoute = 'steer' | 'queue' | 'btw' | 'fork' | 'new-session'

export type TranscriptionResult = {
  transcription: string
  route: VoiceRoute
  agent: string | null
}

// --- attachment detection (V1 voice-attachment.ts)

const VOICE_EXTENSIONS = new Set(['.m4a', '.mp3', '.oga', '.ogg', '.opus', '.wav'])
const VIDEO_EXTENSIONS = new Set(['.avi', '.m4v', '.mkv', '.mov', '.mp4', '.webm'])

export type AttachmentLike = {
  contentType: string | null
  name: string
  duration: number | null
  waveform: string | null
  width: number | null
  height: number | null
}

// Discord reports non-standard aliases (audio/mpeg3) and video/mp4 for
// audio-only .m4a files. https://github.com/remorses/kimaki/issues/235
const AUDIO_TYPE_ALIASES: Record<string, string> = {
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/mpeg3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/x-mpeg-3': 'audio/mpeg',
  'audio/mpg': 'audio/mpeg',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/ogg': 'audio/ogg',
  'audio/opus': 'audio/ogg',
  'application/ogg': 'audio/ogg',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
}

const EXTENSION_AUDIO_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
}

function baseContentType(contentType: string | null) {
  return contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
}

// iOS videos also have a duration: visual media is never a voice message.
// An audio extension wins over a video/* type: .m4a has no video track.
export function isVoiceAttachment(attachment: AttachmentLike): boolean {
  const contentType = baseContentType(attachment.contentType)
  const extension = path.extname(attachment.name).toLowerCase()
  if ((attachment.width ?? 0) > 0 && (attachment.height ?? 0) > 0) return false
  if (VOICE_EXTENSIONS.has(extension)) return true
  if (contentType.startsWith('video/') || VIDEO_EXTENSIONS.has(extension)) return false
  if (contentType.startsWith('audio/')) return true
  return (attachment.duration ?? 0) > 0 || Boolean(attachment.waveform?.trim())
}

// One canonical media type per container, so every provider path matches it.
// Discord voice messages are Ogg Opus.
export function voiceMediaType(attachment: Pick<AttachmentLike, 'contentType' | 'name'>): string {
  const contentType = baseContentType(attachment.contentType)
  const known = AUDIO_TYPE_ALIASES[contentType] ?? EXTENSION_AUDIO_TYPES[path.extname(attachment.name).toLowerCase()]
  if (known) return known
  return contentType.startsWith('audio/') ? contentType : 'audio/ogg'
}

// --- tool schema and prompt

export function buildTranscriptionTool({ agentNames, inSession }: { agentNames: readonly string[]; inSession: boolean }) {
  // btw, fork and queue need a session to fork from or wait for (V1 "contextual routing").
  const routes: VoiceRoute[] = inSession ? ['steer', 'queue', 'btw', 'fork', 'new-session'] : ['steer', 'new-session']
  const properties: Record<string, Record<string, unknown>> = {
    transcription: {
      type: 'string',
      description:
        'The final transcription of the audio, without routing or agent instructions. If silent or incomprehensible, use "[inaudible audio]".',
    },
    route: {
      type: 'string',
      enum: routes,
      description: [
        'Where the message goes. "steer" (default): send it now.',
        inSession ? '"queue": only if the user explicitly says to queue it after the current work.' : null,
        inSession ? '"btw": only if the user explicitly asks a side question ("by the way") to answer without interrupting the current work.' : null,
        inSession ? '"fork": only if the user explicitly asks to fork the session or continue in a new thread with the current context.' : null,
        '"new-session": only if the user explicitly asks for a new chat, session or thread with no history.',
      ]
        .filter((line) => line !== null)
        .join(' '),
    },
    ...(agentNames.length > 0 && {
      agent: {
        type: 'string',
        enum: agentNames,
        description: 'Only if the user explicitly says "use the X agent" or "switch to X agent". Omit otherwise.',
      },
    }),
  }
  return {
    name: TOOL_NAME,
    description: 'MANDATORY: call this tool with the transcription. Text responses are ignored.',
    inputSchema: { type: 'object', properties, required: ['transcription'] },
  }
}

function transcriptionPrompt({ fileTree, agents }: { fileTree: string; agents: ReadonlyArray<{ name: string; description: string }> }) {
  const agentList = agents.map((agent) => `- ${agent.name}${agent.description ? `: ${agent.description}` : ''}`).join('\n')
  return dedent`
    Transcribe this audio for a coding agent. You MUST call the "${TOOL_NAME}" tool; text responses are ignored.

    The speaker gives instructions to an AI coding assistant. Expect file paths, function names, CLI commands and package names.

    Rules:
    - Never change the meaning. Only transcribe; never answer questions or rephrase them as statements.
    - Fix only grammar, punctuation and markdown formatting.
    - Remove routing instructions ("queue this", "new chat", "by the way", "fork this") and agent instructions ("use the plan agent") from the transcription.
    - Route only on explicit requests. Never infer a route or an agent from the task content. "Plan the refactor" is not a request for the plan agent.
    - If nothing is left after removing routing words, return an empty transcription.

    ${agentList ? `Available agents:\n${agentList}` : 'No agents to pick from.'}

    Project files (for spelling names):
    <file_tree>
    ${fileTree}
    </file_tree>
  `
}

// --- response parsing

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(body: string): TranscriptionError | Record<string, unknown> {
  const parsed = errore.try(
    () => ({ value: JSON.parse(body) as unknown }),
    (cause) => new TranscriptionError({ reason: `invalid JSON: ${body.slice(0, 300)}`, cause }),
  )
  if (parsed instanceof Error) return parsed
  if (!isRecord(parsed.value)) return new TranscriptionError({ reason: `not a JSON object: ${body.slice(0, 300)}` })
  return parsed.value
}

// Tool arguments -> result. Unknown or missing route is steer.
export function toTranscriptionResult(args: Record<string, unknown>): EmptyTranscriptionError | TranscriptionResult {
  const transcription = typeof args['transcription'] === 'string' ? args['transcription'].trim() : ''
  if (!transcription) return new EmptyTranscriptionError()
  const route = args['route']
  return {
    transcription,
    route: route === 'queue' || route === 'btw' || route === 'fork' || route === 'new-session' ? route : 'steer',
    agent: typeof args['agent'] === 'string' && args['agent'] ? args['agent'] : null,
  }
}

// OpenAI sends arguments as a JSON string, Gemini as an object.
function fromToolArguments(raw: string | Record<string, unknown>): TranscriptionFailure | TranscriptionResult {
  const args = typeof raw === 'string' ? parseJsonObject(raw) : raw
  if (args instanceof Error) return args
  return toTranscriptionResult(args)
}

const GEMINI_BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE'])

// https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse
export function parseGeminiResponse(body: string): TranscriptionFailure | TranscriptionResult {
  const parsed = parseJsonObject(body)
  if (parsed instanceof Error) return parsed
  const candidate = (Array.isArray(parsed['candidates']) ? parsed['candidates'] : []).find(isRecord)
  if (!candidate) {
    const feedback = parsed['promptFeedback']
    const blockReason = isRecord(feedback) && typeof feedback['blockReason'] === 'string' ? feedback['blockReason'] : null
    if (blockReason) return new TranscriptionBlockedError({ reason: blockReason })
    return new TranscriptionError({ reason: `Gemini returned no candidates: ${body.slice(0, 300)}` })
  }
  const finishReason = typeof candidate['finishReason'] === 'string' ? candidate['finishReason'] : null
  if (finishReason && GEMINI_BLOCKED.has(finishReason)) return new TranscriptionBlockedError({ reason: finishReason })
  if (finishReason && finishReason !== 'STOP' && finishReason !== 'FINISH_REASON_UNSPECIFIED') {
    return new TranscriptionError({ reason: `Gemini finished with ${finishReason}` })
  }
  const content = isRecord(candidate['content']) ? candidate['content'] : {}
  const parts = (Array.isArray(content['parts']) ? content['parts'] : []).filter(isRecord)
  const call = parts.map((part) => part['functionCall']).find(isRecord)
  if (call?.['name'] === TOOL_NAME) return fromToolArguments(isRecord(call['args']) ? call['args'] : {})
  const text = parts.find((part) => typeof part['text'] === 'string' && part['thought'] !== true)?.['text']
  if (typeof text === 'string' && text.trim()) return { transcription: text.trim(), route: 'steer', agent: null }
  return new TranscriptionError({ reason: 'Gemini returned no transcription' })
}

// https://developers.openai.com/api/docs/guides/audio-chat-completions
export function parseOpenAIResponse(body: string): TranscriptionFailure | TranscriptionResult {
  const parsed = parseJsonObject(body)
  if (parsed instanceof Error) return parsed
  const choice = (Array.isArray(parsed['choices']) ? parsed['choices'] : []).find(isRecord)
  const finishReason = choice?.['finish_reason']
  if (finishReason === 'content_filter') return new TranscriptionBlockedError({ reason: 'content_filter' })
  if (finishReason === 'length') return new TranscriptionError({ reason: 'OpenAI response was cut off' })
  const message = isRecord(choice?.['message']) ? choice['message'] : null
  if (!message) return new TranscriptionError({ reason: `OpenAI returned no message: ${body.slice(0, 300)}` })
  const calls = (Array.isArray(message['tool_calls']) ? message['tool_calls'] : []).filter(isRecord)
  const call = calls.map((candidate) => candidate['function']).find((fn) => isRecord(fn) && fn['name'] === TOOL_NAME)
  if (isRecord(call) && typeof call['arguments'] === 'string') return fromToolArguments(call['arguments'])
  const text = typeof message['content'] === 'string' ? message['content'].trim() : ''
  if (text) return { transcription: text, route: 'steer', agent: null }
  return new TranscriptionError({ reason: 'OpenAI returned no transcription' })
}

// --- audio conversion (OpenAI accepts only wav and mp3)

function wavHeader({ dataLength, sampleRate, channels }: { dataLength: number; sampleRate: number; channels: number }) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataLength, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataLength, 40)
  return header
}

// PCM s16le 48 kHz mono from a prism stream -> WAV.
function pcmToWav({ stream, label }: { stream: NodeJS.ReadableStream; label: string }): Promise<TranscriptionError | Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.on('end', () => {
      const pcm = Buffer.concat(chunks)
      if (pcm.length === 0) {
        resolve(new TranscriptionError({ reason: `${label} produced no audio` }))
        return
      }
      resolve(Buffer.concat([wavHeader({ dataLength: pcm.length, sampleRate: 48_000, channels: 1 }), pcm]))
    })
    stream.on('error', (error: Error) => resolve(new TranscriptionError({ reason: `${label} failed: ${error.message}`, cause: error })))
  })
}

// prism constructors throw synchronously when the opus library or the
// ffmpeg binary is missing.
async function oggToWav(input: Buffer): Promise<TranscriptionError | Buffer> {
  const pipeline = errore.try(
    () => {
      const demuxer = new prism.opus.OggDemuxer()
      const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 1, frameSize: 960 })
      demuxer.on('error', (error) => decoder.emit('error', error))
      Readable.from(input).pipe(demuxer).pipe(decoder)
      return decoder
    },
    (cause) => new TranscriptionError({ reason: 'the OGG Opus decoder could not start', cause }),
  )
  if (pipeline instanceof Error) return pipeline
  return pcmToWav({ stream: pipeline, label: 'OGG Opus decode' })
}

async function m4aToWav(input: Buffer): Promise<TranscriptionError | Buffer> {
  const args = ['-analyzeduration', '0', '-loglevel', '0', '-f', 'mp4', '-i', 'pipe:0']
  const transcoder = errore.try(
    () => new prism.FFmpeg({ args: [...args, '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '48000', 'pipe:1'] }),
    (cause) =>
      new TranscriptionError({
        reason: 'M4A voice messages with OpenAI need ffmpeg. Install it (brew install ffmpeg) or use a Gemini key',
        cause,
      }),
  )
  if (transcoder instanceof Error) return transcoder
  Readable.from(input).pipe(transcoder)
  return pcmToWav({ stream: transcoder, label: 'M4A decode with ffmpeg' })
}

async function openAIAudio({ audio, mediaType }: { audio: Buffer; mediaType: string }) {
  if (mediaType === 'audio/mpeg') return { data: audio, format: 'mp3' }
  if (mediaType === 'audio/wav') return { data: audio, format: 'wav' }
  const converted = await (() => {
    if (mediaType === 'audio/ogg') return oggToWav(audio)
    if (mediaType === 'audio/mp4') return m4aToWav(audio)
    return new TranscriptionError({ reason: `unsupported audio type ${mediaType}` })
  })()
  if (converted instanceof Error) return converted
  return { data: converted, format: 'wav' }
}

// --- requests

async function postJson({ url, headers, body, signal }: { url: string; headers: Record<string, string>; body: unknown; signal: AbortSignal }) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  }).catch((cause) => new TranscriptionError({ reason: `request to ${url} failed`, cause }))
  if (response instanceof Error) return response
  const text = await response.text().catch((cause) => new TranscriptionError({ reason: 'reading the response failed', cause }))
  if (text instanceof Error) return text
  if (!response.ok) return new TranscriptionApiError({ status: String(response.status), body: text.slice(0, 500) })
  return text
}

type Tool = ReturnType<typeof buildTranscriptionTool>

async function requestGemini({ apiKey, baseUrl, prompt, audio, mediaType, tool, signal }: ProviderRequest) {
  const raw = await postJson({
    signal,
    url: `${baseUrl}/models/${GEMINI_MODEL}:generateContent`,
    headers: { 'x-goog-api-key': apiKey },
    body: {
      contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: mediaType, data: audio.toString('base64') } }] }],
      tools: [{ functionDeclarations: [{ name: tool.name, description: tool.description, parameters: tool.inputSchema }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [TOOL_NAME] } },
      generationConfig: { temperature: 0.3, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 1024 } },
    },
  })
  if (raw instanceof Error) return raw
  return parseGeminiResponse(raw)
}

// TODO: use the ChatGPT subscription token here once OpenAI allows it. Today chat/completions
// rejects it (missing model.request scope), so the subscription only gets dictation without routing.
async function requestOpenAI({ apiKey, baseUrl, prompt, audio, mediaType, tool, signal }: ProviderRequest) {
  const input = await openAIAudio({ audio, mediaType })
  if (input instanceof Error) return input
  const raw = await postJson({
    signal,
    url: `${baseUrl}/chat/completions`,
    headers: { authorization: `Bearer ${apiKey}` },
    body: {
      model: OPENAI_AUDIO_MODEL,
      temperature: 0.3,
      max_completion_tokens: 2048,
      tools: [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }],
      tool_choice: { type: 'function', function: { name: TOOL_NAME } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'input_audio', input_audio: { data: input.data.toString('base64'), format: input.format } },
          ],
        },
      ],
    },
  })
  if (raw instanceof Error) return raw
  return parseOpenAIResponse(raw)
}

type ProviderRequest = { apiKey: string; baseUrl: string; prompt: string; audio: Buffer; mediaType: string; tool: Tool; signal: AbortSignal }

// Retries transient failures: network, 408/409/429/5xx, bad bodies. Never
// bad keys, refusals or an empty transcription.
function isRetryable(error: TranscriptionFailure): boolean {
  if (error instanceof EmptyTranscriptionError || error instanceof TranscriptionBlockedError) return false
  if (!(error instanceof TranscriptionApiError)) return true
  const status = Number(error.status)
  return status === 408 || status === 409 || status === 429 || status >= 500
}

async function withRetries({ signal, attempt }: { signal: AbortSignal; attempt: () => Promise<TranscriptionFailure | TranscriptionResult> }) {
  for (let number = 1; ; number++) {
    const result = await attempt()
    if (!(result instanceof Error)) return result
    const retry = number < MAX_ATTEMPTS && !signal.aborted && isRetryable(result)
    logger.warn(`transcription attempt ${number}/${MAX_ATTEMPTS} failed${retry ? ', retrying' : ''}`, result)
    if (!retry) return result
    await sleep(RETRY_DELAY_MS * number, undefined, { signal }).catch(() => undefined)
  }
}

// Free Whisper through kimaki.dev, authenticated with the gateway client
// credentials (website POST /api/transcribe). No routing: always steer.
async function transcribeViaGateway({ audio, mediaType, clientId, clientSecret, signal }: {
  audio: Buffer
  mediaType: string
  clientId: string
  clientSecret: string
  signal: AbortSignal
}): Promise<TranscriptionFailure | TranscriptionResult> {
  const response = await fetch(new URL('/api/transcribe', gatewayUrlsFromEnv().website), {
    method: 'POST',
    headers: { authorization: `Bearer ${clientId}:${clientSecret}`, 'content-type': mediaType },
    body: new Uint8Array(audio),
    signal,
  }).catch((cause) => new TranscriptionError({ reason: 'kimaki.dev transcription not reachable', cause }))
  if (response instanceof Error) return response
  const body = await response.text().catch(() => '')
  if (!response.ok) return new TranscriptionApiError({ status: String(response.status), body: body.slice(0, 300) })
  const parsed = parseJsonObject(body)
  if (parsed instanceof Error) return parsed
  return toTranscriptionResult({ transcription: parsed['text'] })
}

// --- ChatGPT subscription
//
// "Sign in with ChatGPT" in OpenCode stores an OAuth token that also works on the dictation
// endpoint of the ChatGPT and Codex desktop apps, billed to the subscription. Private and
// undocumented: multipart `file`, reply `{ text }`, no prompt or tool call. Accepts ogg, m4a,
// mp3 and wav as is. The OpenCode SDK never returns secrets, so the token is read from
// OpenCode's database. Kimaki never refreshes it: refresh tokens rotate, so a refresh here
// would log OpenCode out. An expired token is skipped until OpenCode refreshes it.

type ChatGPTCredential = { accessToken: string; accountId: string | null }

const AUDIO_EXTENSIONS: Record<string, string> = { 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' }

// Same claim the Codex CLI sends as chatgpt-account-id.
function chatGPTAccountId(accessToken: string): string | null {
  const payload = accessToken.split('.')[1] ?? ''
  const claims = errore.try(() => JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown, () => null)
  const auth = isRecord(claims) ? claims['https://api.openai.com/auth'] : null
  return isRecord(auth) && typeof auth['chatgpt_account_id'] === 'string' ? auth['chatgpt_account_id'] : null
}

// Codex logins only. OpenCode's "ChatGPT token sharing" login (chatgpt-token-sharing) gets
// 401 rejected_by_access_enforcement on everything but api.openai.com/v1/responses and /models:
// no dictation, no GPT-Live, no Codex backend.
const CODEX_METHODS = new Set(['chatgpt-browser', 'chatgpt-headless'])

// The active (else newest) unexpired Codex OAuth credential. null when OpenCode has none.
export async function chatGPTCredential({ dbFile, now = Date.now() }: { dbFile: string; now?: number }): Promise<TranscriptionError | ChatGPTCredential | null> {
  if (!fs.existsSync(dbFile)) return null
  const client = createClient({ url: ':memory:' })
  const rows = await client
    .execute({ sql: 'ATTACH DATABASE ? AS opencode', args: [`file:${dbFile}?mode=ro`] })
    .then(() =>
      client.execute(`SELECT value FROM opencode.credential WHERE integration_id = 'openai' ORDER BY active DESC, time_updated DESC`),
    )
    .catch((cause) => new TranscriptionError({ reason: `reading OpenCode credentials from ${dbFile} failed`, cause }))
    .finally(() => client.close())
  if (rows instanceof Error) return rows
  for (const row of rows.rows) {
    const raw = row['value']
    const value = typeof raw === 'string' ? errore.try(() => JSON.parse(raw) as unknown, () => null) : null
    if (!isRecord(value) || value['type'] !== 'oauth' || typeof value['access'] !== 'string') continue
    if (typeof value['methodID'] !== 'string' || !CODEX_METHODS.has(value['methodID'])) continue
    if (typeof value['expires'] === 'number' && value['expires'] <= now + 60_000) {
      logger.log('OpenCode Codex token expired, skipping it until OpenCode refreshes it')
      continue
    }
    return { accessToken: value['access'], accountId: chatGPTAccountId(value['access']) }
  }
  return null
}

// Multipart `file` (plus `fields`) in, `{ text }` out: ChatGPT dictation and Whisper servers.
async function transcribeFile({ name, url, headers, fields = {}, audio, mediaType, signal }: {
  // For the error when the server is not reachable.
  name: string
  url: string
  headers: Record<string, string>
  fields?: Record<string, string>
  audio: Buffer
  mediaType: string
  signal: AbortSignal
}): Promise<TranscriptionFailure | TranscriptionResult> {
  const form = new FormData()
  form.append('file', new File([new Uint8Array(audio)], `voice.${AUDIO_EXTENSIONS[mediaType] ?? 'ogg'}`, { type: mediaType }))
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  const response = await fetch(url, { method: 'POST', headers, body: form, signal })
    .catch((cause) => new TranscriptionError({ reason: `${name} not reachable`, cause }))
  if (response instanceof Error) return response
  const body = await response.text().catch(() => '')
  if (!response.ok) return new TranscriptionApiError({ status: String(response.status), body: body.slice(0, 300) })
  const parsed = parseJsonObject(body)
  if (parsed instanceof Error) return parsed
  return toTranscriptionResult({ transcription: parsed['text'] })
}

function transcribeViaChatGPT({ credential, baseUrl, audio, mediaType, signal }: {
  credential: ChatGPTCredential
  baseUrl: string
  audio: Buffer
  mediaType: string
  signal: AbortSignal
}) {
  return transcribeFile({
    name: 'ChatGPT transcription',
    url: `${baseUrl}/transcribe`,
    headers: {
      authorization: `Bearer ${credential.accessToken}`,
      ...(credential.accountId && { 'chatgpt-account-id': credential.accountId }),
    },
    audio,
    mediaType,
    signal,
  })
}

// --- Local Whisper (KIMAKI_WHISPER_URL)
//
// Any server with the standard OpenAI speech-to-text API: speaches, faster-whisper-server,
// whisper.cpp server, LocalAI. POST <url>/audio/transcriptions with multipart `file` + `model`.
// https://platform.openai.com/docs/api-reference/audio/createTranscription

type LocalWhisper = { url: string; model: string; apiKey: string | null }

function localWhisperFromEnv(): LocalWhisper | null {
  const url = process.env['KIMAKI_WHISPER_URL']?.trim().replace(/\/+$/, '')
  if (!url) return null
  return {
    url,
    model: process.env['KIMAKI_WHISPER_MODEL']?.trim() || 'whisper-1',
    apiKey: process.env['KIMAKI_WHISPER_API_KEY']?.trim() || null,
  }
}

function transcribeViaLocalWhisper({ whisper, audio, mediaType, signal }: { whisper: LocalWhisper; audio: Buffer; mediaType: string; signal: AbortSignal }) {
  return transcribeFile({
    name: `Whisper server at ${whisper.url}`,
    url: `${whisper.url}/audio/transcriptions`,
    headers: whisper.apiKey ? { authorization: `Bearer ${whisper.apiKey}` } : {},
    fields: { model: whisper.model },
    audio,
    mediaType,
    signal,
  })
}

// --- routing

export function parseVoiceMessage(result: TranscriptionResult): Route {
  return { kind: result.route, text: result.transcription, ...(result.agent && { agent: result.agent }) }
}

async function projectFileTree(directory: string): Promise<string> {
  const result = await execFileAsync('git', ['ls-files'], { cwd: directory, timeout: 5_000, maxBuffer: 10_000_000 }).catch(
    () => null,
  )
  return result?.stdout.split('\n').slice(0, 400).join('\n') ?? ''
}

export type TranscriptionBaseUrls = { chatgpt?: string; openai?: string; gemini?: string }

// Usable audio API keys, best first: any OpenAI key (stored, then env) before any Gemini key.
// Gemini's content filter blocks harmless voice messages, so a stored Gemini key must not win over env OpenAI.
// Callers choose the bot_api_keys row: transcription by bot token, `kimaki tts` any row.
export function audioKeyCandidates(stored: { openai_api_key: string | null; gemini_api_key: string | null } | null | undefined) {
  const candidates = [
    { provider: 'openai' as const, apiKey: stored?.openai_api_key },
    { provider: 'openai' as const, apiKey: process.env['OPENAI_API_KEY'] },
    { provider: 'gemini' as const, apiKey: stored?.gemini_api_key },
    { provider: 'gemini' as const, apiKey: process.env['GEMINI_API_KEY'] },
  ]
  return candidates.flatMap(({ provider, apiKey }) => (apiKey ? [{ provider, apiKey }] : []))
}

type Transcriber =
  | { kind: 'openai' | 'gemini'; apiKey: string }
  | { kind: 'chatgpt'; credential: ChatGPTCredential }
  | { kind: 'gateway'; clientId: string; clientSecret: string }
  | { kind: 'local-whisper'; whisper: LocalWhisper }

// Best first: OpenAI key (routing tool call), ChatGPT subscription and Gemini key, then hosted Whisper.
// ChatGPT and Whisper only transcribe, so the route is always steer.
// A local Whisper server is the only one: its failure must not send the audio to the cloud.
async function transcribers({ db, token, opencodeDbFile }: { db: KimakiDb; token: string; opencodeDbFile: string }): Promise<DbError | Transcriber[]> {
  const whisper = localWhisperFromEnv()
  if (whisper) return [{ kind: 'local-whisper', whisper }]
  const [row, credential] = await Promise.all([
    db.query.bot_tokens
      .findFirst({ where: { token }, with: { api_keys: true } })
      .catch((e) => new DbError({ operation: 'read transcription keys', cause: e })),
    chatGPTCredential({ dbFile: opencodeDbFile }),
  ])
  if (row instanceof Error) return row
  if (credential instanceof Error) logger.warn('ChatGPT credential not readable', credential)
  const keys = audioKeyCandidates(row?.api_keys)
  const openai = keys.find((key) => key.provider === 'openai')
  const gemini = keys.find((key) => key.provider === 'gemini')
  const credentials = row ? credentialsFromRow(row) : null
  const [clientId, clientSecret] = credentials?.mode === 'gateway' ? credentials.token.split(':') : []
  return [
    ...(openai ? [{ kind: 'openai' as const, apiKey: openai.apiKey }] : []),
    ...(credential && !(credential instanceof Error) ? [{ kind: 'chatgpt' as const, credential }] : []),
    ...(gemini ? [{ kind: 'gemini' as const, apiKey: gemini.apiKey }] : []),
    ...(clientId && clientSecret ? [{ kind: 'gateway' as const, clientId, clientSecret }] : []),
  ]
}

// Each transcriber in order until one succeeds. A provider failure or content filter
// refusal moves on to the next; an empty transcription is final.
export async function transcribe({
  db,
  token,
  opencodeDbFile,
  baseUrls = {},
  audio,
  mediaType,
  directory,
  agents,
  inSession,
  onRetry,
}: {
  db: KimakiDb
  // The running bot's token: selects its bot_tokens row and API keys.
  token: string
  // OpenCode's SQLite file with the ChatGPT credential (opencodeDbFile()).
  opencodeDbFile: string
  baseUrls?: TranscriptionBaseUrls
  audio: Buffer
  // Canonical type from voiceMediaType().
  mediaType: string
  directory: string
  agents: ReadonlyArray<{ name: string; description: string }>
  inSession: boolean
  // Before each wait between rounds; `attempt` is the number of the coming round.
  onRetry?: (retry: { delayMs: number; attempt: number }) => void
}): Promise<DbError | NoTranscriptionKeyError | TranscriptionFailure | TranscriptionResult> {
  const list = await transcribers({ db, token, opencodeDbFile })
  if (list instanceof Error) return list
  const tool = buildTranscriptionTool({ agentNames: agents.map((agent) => agent.name), inSession })
  const prompt = list.some((entry) => entry.kind === 'openai' || entry.kind === 'gemini')
    ? transcriptionPrompt({ fileTree: await projectFileTree(directory), agents })
    : ''
  const timeoutMs = transcriptionTimeoutMs(list)
  const signal = AbortSignal.timeout(timeoutMs)
  const run = (entry: Transcriber) => {
    if (entry.kind === 'gateway') return withRetries({ signal, attempt: () => transcribeViaGateway({ audio, mediaType, ...entry, signal }) })
    if (entry.kind === 'local-whisper') return withRetries({ signal, attempt: () => transcribeViaLocalWhisper({ whisper: entry.whisper, audio, mediaType, signal }) })
    if (entry.kind === 'chatgpt') {
      return withRetries({ signal, attempt: () => transcribeViaChatGPT({ credential: entry.credential, baseUrl: baseUrls.chatgpt ?? CHATGPT_BASE_URL, audio, mediaType, signal }) })
    }
    const request = { apiKey: entry.apiKey, prompt, audio, mediaType, tool, signal }
    if (entry.kind === 'openai') return withRetries({ signal, attempt: () => requestOpenAI({ ...request, baseUrl: baseUrls.openai ?? OPENAI_BASE_URL }) })
    return withRetries({ signal, attempt: () => requestGemini({ ...request, baseUrl: baseUrls.gemini ?? GEMINI_BASE_URL }) })
  }
  let last: TranscriptionFailure | NoTranscriptionKeyError = new NoTranscriptionKeyError()
  // Rounds: an outage or network drop longer than the quick retries is retried until the timeout.
  for (let round = 0; ; round++) {
    let transient = false
    for (const entry of list) {
      if (signal.aborted) return new TranscriptionError({ reason: `no answer within ${timeoutMs / 60_000} minutes (${last.message})` })
      const result = await run(entry)
      if (!(result instanceof Error) || result instanceof EmptyTranscriptionError) return result
      logger.warn(`${entry.kind} transcription failed${entry === list.at(-1) ? '' : ', trying the next provider'}`, result)
      transient ||= isRetryable(result)
      last = result
    }
    if (!transient) return last
    const delay = Math.min(ROUND_DELAY_MS * 2 ** round, MAX_ROUND_DELAY_MS)
    logger.warn(`every transcriber failed, trying them again in ${delay / 1000}s`)
    onRetry?.({ delayMs: delay, attempt: round + 2 })
    await sleep(delay, undefined, { signal }).catch(() => undefined)
  }
}

// --- text to speech (`kimaki tts`)
//
//   OpenAI: POST /audio/speech, mp3 bytes.
//     https://developers.openai.com/api/reference/resources/audio/subresources/speech/methods/create
//   Gemini: generateContent with responseModalities ['AUDIO'], base64 PCM
//     (audio/L16, 24 kHz mono), wrapped in a WAV header here.
//     https://ai.google.dev/gemini-api/docs/speech-generation

export class SpeechError extends errore.createTaggedError({
  name: 'SpeechError',
  message: 'Speech generation failed: $reason',
}) {}

export type SpeechProvider = 'openai' | 'gemini'

const DEFAULT_VOICES: Record<SpeechProvider, string> = { openai: 'alloy', gemini: 'Kore' }
const OPENAI_TTS_MODEL = 'gpt-4o-mini-tts'
const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts'

async function postSpeech({ url, headers, body }: { url: string; headers: Record<string, string>; body: string }): Promise<SpeechError | Response> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    .catch((cause) => new SpeechError({ reason: `request to ${url} failed`, cause }))
  if (response instanceof Error) return response
  if (response.ok) return response
  const text = await response.text().catch(() => '')
  return new SpeechError({ reason: `HTTP ${response.status}: ${text.slice(0, 500)}` })
}

// The provider follows the key: sk-* is OpenAI, anything else Gemini.
export async function generateSpeech({
  text,
  apiKey,
  provider = apiKey.startsWith('sk-') ? 'openai' : 'gemini',
  voice,
  instructions,
  speed,
  baseUrls = {},
}: {
  text: string
  apiKey: string
  provider?: SpeechProvider
  // OpenAI: alloy, echo, nova, ... Gemini: Kore, Puck, Charon, ...
  voice?: string
  // OpenAI only: style, e.g. "Speak calmly".
  instructions?: string
  // OpenAI only: 0.25 to 4.0.
  speed?: number
  baseUrls?: TranscriptionBaseUrls
}): Promise<SpeechError | { audio: Buffer; mediaType: 'audio/mp3' | 'audio/wav' | (string & {}) }> {
  if (provider === 'openai') {
    const response = await postSpeech({
      url: `${baseUrls.openai ?? OPENAI_BASE_URL}/audio/speech`,
      headers: { authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: OPENAI_TTS_MODEL, input: text, voice: voice || DEFAULT_VOICES.openai, response_format: 'mp3', ...(instructions && { instructions }), ...(speed && { speed }) }),
    })
    if (response instanceof Error) return response
    const audio = await response.arrayBuffer().then((buffer) => Buffer.from(buffer), (cause) => new SpeechError({ reason: 'reading OpenAI audio failed', cause }))
    if (audio instanceof Error) return audio
    if (audio.length === 0) return new SpeechError({ reason: 'OpenAI returned empty audio' })
    return { audio, mediaType: 'audio/mp3' }
  }
  // Fields: https://ai.google.dev/api/generate-content#SpeechConfig
  const response = await postSpeech({
    url: `${baseUrls.gemini ?? GEMINI_BASE_URL}/models/${GEMINI_TTS_MODEL}:generateContent`,
    headers: { 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || DEFAULT_VOICES.gemini } } } },
    }),
  })
  if (response instanceof Error) return response
  const raw = await response.text().catch((cause) => new SpeechError({ reason: 'reading Gemini response failed', cause }))
  if (raw instanceof Error) return raw
  const parsed = parseJsonObject(raw)
  if (parsed instanceof Error) return new SpeechError({ reason: parsed.message, cause: parsed })
  const candidate = (Array.isArray(parsed['candidates']) ? parsed['candidates'] : []).find(isRecord)
  const content = isRecord(candidate?.['content']) ? candidate['content'] : {}
  const inline = (Array.isArray(content['parts']) ? content['parts'] : []).filter(isRecord).map((part) => part['inlineData']).find(isRecord)
  const data = typeof inline?.['data'] === 'string' ? Buffer.from(inline['data'], 'base64') : null
  if (!data?.length) return new SpeechError({ reason: `Gemini returned no audio: ${raw.slice(0, 300)}` })
  const mediaType = (typeof inline?.['mimeType'] === 'string' ? inline['mimeType'] : 'audio/wav').toLowerCase()
  // Raw PCM plays nowhere; a WAV header makes it a normal audio file.
  if (!mediaType.startsWith('audio/l16') && !mediaType.startsWith('audio/pcm')) return { audio: data, mediaType }
  const sampleRate = Number(/rate=(\d+)/.exec(mediaType)?.[1] ?? 24_000)
  return { audio: Buffer.concat([wavHeader({ dataLength: data.length, sampleRate, channels: 1 }), data]), mediaType: 'audio/wav' }
}

// --- Audio API keys (/transcription-key, `kimaki bot keys set`). Stored per
// bot in bot_api_keys; transcription and `kimaki tts` read them first.

export const TRANSCRIPTION_KEY_MODAL = 'transcription_key_modal'

// Writes only the given keys of the bot that uses `token`.
export async function saveAudioKeys({ db, token, openai, gemini }: { db: KimakiDb; token: string; openai?: string; gemini?: string }): Promise<DbError | ConfigError | void> {
  const values = { ...(openai && { openai_api_key: openai }), ...(gemini && { gemini_api_key: gemini }) }
  if (Object.keys(values).length === 0) return new ConfigError({ reason: 'Pass --openai <key> or --gemini <key>' })
  const bot = await db.query.bot_tokens.findFirst({ where: { token } }).catch((cause) => new DbError({ operation: 'read bot_tokens', cause }))
  if (bot instanceof Error) return bot
  if (!bot) return new ConfigError({ reason: 'No saved bot credentials. Start kimaki once to onboard.' })
  const saved = await db.insert(schema.bot_api_keys).values({ app_id: bot.app_id, ...values })
    .onConflictDoUpdate({ target: schema.bot_api_keys.app_id, set: values })
    .then(() => undefined)
    .catch((cause) => new DbError({ operation: 'write bot_api_keys', cause }))
  if (saved instanceof Error) return saved
}

export function transcriptionKeyModal(): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId('apikey')
    .setLabel('OpenAI or Gemini API key')
    .setPlaceholder('sk-... or AIza...')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
  return new ModalBuilder()
    .setCustomId(TRANSCRIPTION_KEY_MODAL)
    .setTitle('Audio API key')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input))
}

// The provider follows the key prefix, like V1: sk-* is OpenAI, anything else Gemini.
export async function handleTranscriptionKeyModal({ interaction, db }: { interaction: ModalSubmitInteraction; db: KimakiDb }): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const key = interaction.fields.getTextInputValue('apikey').trim()
  if (!key) {
    await interaction.editReply({ content: 'API key is required.' })
    return
  }
  const provider = key.startsWith('sk-') ? 'openai' : 'gemini'
  const saved = await saveAudioKeys({ db, token: interaction.client.token, [provider]: key })
  if (saved instanceof Error) {
    logger.warn(`save audio key`, saved)
    await interaction.editReply({ content: saved.message })
    return
  }
  await interaction.editReply({ content: `${{ openai: 'OpenAI', gemini: 'Gemini' }[provider]} API key saved. Voice transcription and speech generation are now enabled.` })
}
