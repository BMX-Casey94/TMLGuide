/**
 * POST /api/transcribe — Speech-to-text for "Ask the guide".
 *
 * Uses the configured OpenRouter multimodal model (Gemini 3.1 Flash Lite by
 * default, which natively accepts audio) to transcribe short spoken questions
 * from browsers where Web Speech API is absent or blocked (Brave, Firefox,
 * Arc, iOS/Android webviews).
 *
 * Audio is processed in memory only and never written to disk or logged.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  OPENROUTER_APP_TITLE,
  OPENROUTER_ENDPOINT,
  PROVIDER_TIMEOUT_MS,
  estimateCostPence,
  readProviderConfig,
} from "@/lib/ai/provider";
import { getSpendLedger } from "@/lib/ai/spend-cap";
import { readBoundedBody } from "@/lib/http/json";
import { getAllowedOrigins } from "@/lib/security/allowed-origins";
import { getTrustedClientIp, hashClientIp } from "@/lib/security/client-ip";
import { isAllowedOrigin } from "@/lib/security/origin";
import { getRateLimiter, RateLimiterUnavailableError } from "@/lib/security/rate-limit";

/** ~1.5 MB covers up to ~30 seconds of compressed Opus/AAC voice audio in base64. */
export const MAX_BODY_BYTES = 1_536 * 1024;
export const RATE_LIMIT_MAX = 15;
export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_BUCKET = "transcribe";
const MAX_OUTPUT_TOKENS = 200;

const ALLOWED_FORMATS = ["webm", "ogg", "mp4", "m4a", "wav", "mp3"] as const;

const transcribeSchema = z.strictObject({
  audio: z
    .string({ error: "audio is required" })
    .min(32, { error: "audio recording is too short" })
    .max(1_500_000, { error: "audio recording is too large" })
    .regex(/^[A-Za-z0-9+/=]+$/, { error: "audio must be valid base64" }),
  format: z.enum(ALLOWED_FORMATS, { error: "unsupported audio format" }),
});

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  return (value.split(";")[0]?.trim().toLowerCase() ?? "") === "application/json";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: Request): Promise<NextResponse> {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return jsonResponse({ error: "Content-Type must be application/json" }, 415);
  }

  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (!Number.isFinite(declared) || declared < 0) {
      return jsonResponse({ error: "Invalid Content-Length header" }, 400);
    }
    if (declared > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Recording is too large. Keep voice questions under 25 seconds." }, 413);
    }
  }

  if (!isAllowedOrigin(request, getAllowedOrigins())) {
    return jsonResponse({ error: "Cross-origin request rejected" }, 403);
  }

  const clientIp = getTrustedClientIp(request.headers);
  const identity = await hashClientIp(clientIp);
  const limiter = getRateLimiter();

  let limit;
  try {
    limit = await limiter.check({
      name: RATE_LIMIT_BUCKET,
      identifier: identity,
      limit: RATE_LIMIT_MAX,
      windowMs: RATE_LIMIT_WINDOW_MS,
    });
  } catch (error) {
    const detail = error instanceof RateLimiterUnavailableError ? "limiter unavailable" : "limiter error";
    console.error(`[transcribe] Rate limiter failed (${detail})`);
    return jsonResponse({ error: "Voice input is temporarily unavailable. Please try again shortly." }, 503, {
      "Retry-After": "30",
    });
  }

  if (!limit.allowed) {
    return jsonResponse({ error: "Too many voice requests. Please try again shortly." }, 429, {
      "Retry-After": String(limit.retryAfterSec),
    });
  }

  const read = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!read.ok) {
    return jsonResponse(
      { error: read.reason === "too-large" ? "Recording is too large." : "Could not read audio data." },
      read.reason === "too-large" ? 413 : 400,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(read.text);
  } catch {
    return jsonResponse({ error: "Request body must be valid JSON" }, 400);
  }

  const parsed = transcribeSchema.safeParse(payload);
  if (!parsed.success) {
    return jsonResponse({ error: parsed.error.issues[0]?.message ?? "Invalid audio payload" }, 422);
  }

  const config = readProviderConfig();
  if (!config.ok || config.id !== "openrouter") {
    return jsonResponse({ error: "Voice transcription is not configured on this deployment." }, 503);
  }

  const ledger = getSpendLedger();
  const reservationPence = estimateCostPence(config.model, 1500, MAX_OUTPUT_TOKENS, config.usdPerGbp);
  const reservation = await ledger.reserve(reservationPence);
  if (!reservation.ok) {
    return jsonResponse(
      {
        error:
          reservation.code === "spend-cap"
            ? "Monthly AI budget reached. Please type your question."
            : "Voice transcription is temporarily unavailable.",
      },
      503,
    );
  }

  const requestBody = {
    model: config.model,
    temperature: 0,
    max_tokens: MAX_OUTPUT_TOKENS,
    stream: false,
    provider: { data_collection: "deny" },
    usage: { include: true },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Transcribe the spoken question in this audio verbatim in English. Output ONLY the plain transcribed text with no quotes, markdown, or commentary. If there is no clear speech, output an empty string.",
          },
          {
            type: "input_audio",
            input_audio: {
              data: parsed.data.audio,
              format: parsed.data.format,
            },
          },
        ],
      },
    ],
  };

  let upstream: Response;
  try {
    upstream = await fetch(OPENROUTER_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "HTTP-Referer": config.referer,
        "X-Title": OPENROUTER_APP_TITLE,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    await ledger.reconcile(reservation.reservedPence, 0);
    return jsonResponse({ error: "Voice transcription timed out. Please try again." }, 502);
  }

  if (!upstream.ok) {
    await ledger.reconcile(reservation.reservedPence, 0);
    console.warn(`[transcribe] OpenRouter responded with HTTP ${upstream.status}`);
    return jsonResponse({ error: "Could not transcribe audio. Please try again or type your question." }, 502);
  }

  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    await ledger.reconcile(reservation.reservedPence, 0);
    return jsonResponse({ error: "Could not transcribe audio." }, 502);
  }

  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
  const costUsd = Number(usage.cost);
  const actualPence =
    Number.isFinite(costUsd) && costUsd >= 0
      ? Math.ceil((costUsd / config.usdPerGbp) * 100)
      : reservationPence;
  await ledger.reconcile(reservation.reservedPence, Math.max(0, actualPence));

  const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
  const first = choices[0];
  const message = isRecord(first) && isRecord(first.message) ? first.message : null;
  const rawText = message && typeof message.content === "string" ? message.content : "";
  const cleaned = rawText
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);

  return jsonResponse({ text: cleaned }, 200);
}

export function GET(): NextResponse {
  return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
}
