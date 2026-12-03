"use client";

/**
 * The "Ask the guide" client, as a chat surface rather than a form.
 *
 * The API is unchanged: one `POST /api/ask` per question, the same request body and
 * the same `AskResponseBody`. What changed is the shape of the interface — a fixed
 * header, a scrolling thread and a composer pinned to the bottom of the card, which
 * is how a reader expects an assistant to behave and which keeps the question box in
 * one place instead of below a growing answer.
 *
 * Everything the reader sees is either their own input, a refusal string the server
 * chose, or a citation the server assembled from its own records — never model output
 * rendered as HTML. An answer is split into paragraphs and each is set as text content
 * with `white-space: pre-wrap`, so a model that emits markup renders it as characters
 * rather than as structure.
 *
 * ## What is deliberately *not* here
 *
 * No `localStorage`, no `sessionStorage`, no cookie, no request that writes the thread
 * anywhere. The conversation is React state and dies with the tab. The page promises
 * that questions are not kept as transcripts, and that promise is only true because
 * there is nowhere in this file that could keep one.
 *
 * ## Accessibility decisions, each of which has a reason
 *
 * - **One announcement channel.** A single visually hidden `role="status"` region,
 *   placed before the thread in the DOM, carries the outcome: "The guide has answered",
 *   or the refusal reason. While a request is in flight it stays empty, because the
 *   thinking bubble is itself a polite status and saying "Reading the guide" twice is
 *   noise. Putting it first also means the visible thread can grow without moving the
 *   live region, which some screen readers handle badly.
 * - **Focus stays in the composer.** After an answer the reader is still in the text
 *   field, so a follow-up is one keystroke away; the status region is what tells them
 *   the answer arrived. Moving focus into the thread, as a one-shot answer panel would,
 *   would fight the conversation.
 * - **Send is disabled until the question is usable.** The field error is a fallback
 *   for Enter on a question that is too short, not the primary way to find out.
 * - **The thread is a list.** Count and position come from real list semantics rather
 *   than from visual stacking.
 * - **The character counter is `aria-live="off"`.** Announcing a count on every
 *   keystroke is noise; it is still readable on demand and bound with
 *   `aria-describedby`.
 * - **A request in flight is cancelled** when the component unmounts or the reader
 *   starts a new chat, so a closed tab does not leave a provider call running against
 *   the monthly budget.
 */

import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import type { Edition } from "@/lib/ai/knowledge";
import { TurnstileWidget } from "./turnstile-widget";
import "./ai.css";

/** One citation as the panel renders it, from `POST /api/ask`. */
export interface AskCitation {
  readonly index: number;
  readonly sourceUrl: string;
  readonly sourceTitle: string;
  readonly lastVerified: string;
  readonly live: boolean;
}

/** The response contract, exported so a test can build one without duplicating it. */
export interface AskAnswer {
  readonly answer: string;
  readonly citations: readonly AskCitation[];
  readonly lastVerified: string | null;
  readonly refusal: { readonly reason: string; readonly message: string } | null;
  readonly model: string;
}

export const MAX_QUESTION_LENGTH = 500;

/** Matches `MIN_QUESTION_CHARS` in `src/lib/ai/prompt.ts`, which the route enforces. */
const MIN_QUESTION_LENGTH = 3;

/**
 * How many prior messages are sent as context.
 *
 * The route's schema caps `history` at six array elements, so this is six messages
 * — up to three exchanges — not six exchanges. Sending the larger number would be
 * a guaranteed `422` on the third follow-up, which is exactly the moment the
 * conversation starts to need context.
 */
export const MAX_HISTORY_MESSAGES = 6;

/** The per-turn cap the route's schema enforces. */
export const MAX_HISTORY_TURN_LENGTH = 600;

interface EditionOption {
  readonly value: Edition;
  readonly label: string;
}

export const EDITION_OPTIONS: readonly EditionOption[] = [
  { value: "all", label: "All editions" },
  { value: "belgium", label: "Belgium" },
  { value: "winter", label: "Winter" },
  { value: "brasil", label: "Brasil" },
];

/** The starter prompts, so a reader with no question in mind has somewhere to start. */
export const STARTER_QUESTIONS: readonly string[] = [
  "How much is a Belgium 2027 day pass?",
  "What is the ticket limit per Tomorrowland Account?",
  "How much is the Winter 7-Day Festival Ticket?",
  "Is one Pearl worth the same in 2027?",
];

const DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "18 Nov 2026", or null when the value is not a parseable date. */
export function formatCheckedDate(iso: string | null): string | null {
  if (iso === null) return null;
  const normalised = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00Z` : iso;
  const date = new Date(normalised);
  if (Number.isNaN(date.getTime())) return null;
  return DATE_FORMATTER.format(date);
}

/** True when the response body has the shape this component renders. */
function isAskAnswer(value: unknown): value is AskAnswer {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<AskAnswer>;
  if (typeof candidate.answer !== "string") return false;
  if (!Array.isArray(candidate.citations)) return false;
  if (candidate.refusal !== null && typeof candidate.refusal !== "object") return false;
  return typeof candidate.model === "string";
}

/**
 * Splits an answer on blank lines so each block is its own paragraph.
 */
type TurnStatus = "loading" | "answered" | "refused" | "error";

export interface Turn {
  readonly id: number;
  readonly question: string;
  readonly edition: Edition;
  readonly status: TurnStatus;
  readonly answer: AskAnswer | null;
  readonly errorMessage: string | null;
}

/** One prior message, in the shape `POST /api/ask` accepts. */
export interface HistoryTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** Refusal reasons that are about the question, rather than about the service. */
const CONTENT_REFUSALS: ReadonlySet<string> = new Set([
  "no-sources",
  "not-published",
  "out-of-scope",
  "prompt-injection",
]);

/**
 * The prior turns to send with a new question.
 *
 * Rules, each with a reason:
 *
 * - A `loading` or `error` turn contributes nothing. It is a placeholder or a
 *   failed request, and replaying it tells the model the guide said something it
 *   never said.
 * - An answered turn contributes the question and the answer, with citation
 *   markers stripped. Those numbers refer to passages from the earlier call and
 *   mean nothing in this one; a model that reads "[1]" in its own history may
 *   reuse it for a different passage.
 * - A refusal contributes the question and the refusal message, but only when the
 *   refusal was about the question (no sources, not published, out of scope, an
 *   instruction refused). A service refusal — the spend cap, an unconfigured
 *   deployment, an outage — is not about the question at all, and repeating it in
 *   the history would invite the model to say the service is down in an answer
 *   that is otherwise fine.
 * - Each message is trimmed to the route's cap, and the list keeps the most recent
 *   {@link MAX_HISTORY_MESSAGES} messages, oldest first.
 */
export function buildHistory(turns: readonly Turn[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];

  for (const turn of turns) {
    if (turn.status === "loading" || turn.status === "error") continue;
    if (turn.status === "refused") {
      const refusal = turn.answer?.refusal ?? null;
      if (refusal === null || !CONTENT_REFUSALS.has(refusal.reason)) continue;
    }

    const question = turn.question.trim();
    if (question.length > 0) {
      out.push({ role: "user", content: question.slice(0, MAX_HISTORY_TURN_LENGTH) });
    }

    const answer = turn.answer;
    if (answer === null) continue;
    const text =
      answer.refusal === null ? cleanInlineCitations(answer.answer).trim() : answer.refusal.message.trim();
    if (text.length > 0) {
      out.push({ role: "assistant", content: text.slice(0, MAX_HISTORY_TURN_LENGTH) });
    }
  }

  return out.slice(-MAX_HISTORY_MESSAGES);
}

interface AskGuideProps {
  /**
   * The Cloudflare Turnstile site key, when the deployment has one.
   *
   * Passed as a prop rather than read from `process.env` here so the value is inlined
   * at build time on the server and this component stays free of environment access,
   * which a client bundle must not have.
   */
  readonly turnstileSiteKey?: string;
}

const DEFAULT_EDITION_LABEL = "All editions";

/** The two composer errors, named once so the keyboard path and the button path agree. */
const TOO_SHORT = "Please type a question of at least three characters.";
const CHECK_PENDING = "The verification check has not finished. Please try again in a moment.";

export function AskGuide({ turnstileSiteKey }: AskGuideProps) {
  const [question, setQuestion] = useState("");
  const [edition, setEdition] = useState<Edition>("all");
  const [turns, setTurns] = useState<readonly Turn[]>([]);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  /*
    Bumped after every request. A Turnstile token is single use, and the widget only
    issues one per mount, so remounting it is what gives the next question a fresh
    token. Without this the second question in a conversation would always be refused.
  */
  const [turnstileRound, setTurnstileRound] = useState(0);
  const [editionMenuOpen, setEditionMenuOpen] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const editionMenuRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const nextTurnId = useRef(0);
  /*
    A synchronous in-flight guard. `pending` is derived from state, so it is only correct
    after React has re-rendered; two Enter presses in the same tick would both pass a
    `pending` check, and the second request would abort the first and leave its turn
    stuck on "Reading the guide" for ever. This ref is written before any await.
  */
  const busyRef = useRef(false);
  /*
    The thread as it stood at the last commit. `ask` is a callback that deliberately
    does not depend on `turns` — it would be rebuilt on every render, and a keyboard
    handler reads the latest `ask` — so the prior turns for a question are read from
    here. A user event always fires after commit, so this is current when it matters.
  */
  const turnsRef = useRef<readonly Turn[]>([]);

  // Speech-to-text via MediaRecorder + POST /api/transcribe (works across Chrome, Brave, Edge, Firefox, Safari).
  const [speechSupported, setSpeechSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fieldId = useId();
  const headingId = useId();
  const hintId = useId();
  const errorId = useId();
  const counterId = useId();
  const editionLabelId = useId();

  const pending = turns.some((turn) => turn.status === "loading");
  const lastTurn = turns.length === 0 ? undefined : turns[turns.length - 1];
  const verificationReady = turnstileSiteKey === undefined || turnstileToken !== null;
  const trimmed = question.trim();
  /*
    Send is disabled only when there is nothing to send. A too-short question keeps the
    button live so that pressing it produces the sentence that explains the problem,
    rather than a control that refuses without saying why.
  */
  const canSend = !pending && trimmed.length > 0;
  const nearLimit = MAX_QUESTION_LENGTH - question.length <= 50;
  const editionLabel =
    EDITION_OPTIONS.find((option) => option.value === edition)?.label ?? DEFAULT_EDITION_LABEL;

  const releaseRecorder = useCallback(() => {
    if (recordTimerRef.current !== null) {
      clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    const stream = streamRef.current;
    if (stream !== null) {
      for (const track of stream.getTracks()) track.stop();
      streamRef.current = null;
    }
    recorderRef.current = null;
  }, []);

  // A request in flight is cancelled if the reader navigates away.
  useEffect(() => {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function" &&
      typeof MediaRecorder === "function"
    ) {
      setSpeechSupported(true);
    }
    return () => {
      requestRef.current?.abort();
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore.
        }
      }
      releaseRecorder();
    };
  }, [releaseRecorder]);

  const stopListening = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder !== null && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        releaseRecorder();
      }
    } else {
      releaseRecorder();
    }
    setListening(false);
  }, [releaseRecorder]);

  const toggleListening = useCallback(async () => {
    if (transcribing) return;
    if (listening) {
      stopListening();
      return;
    }

    if (
      typeof navigator === "undefined" ||
      typeof navigator.mediaDevices?.getUserMedia !== "function" ||
      typeof MediaRecorder !== "function"
    ) {
      return;
    }

    setFieldError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setFieldError("Microphone access was denied. Allow microphone permission in your browser settings to dictate.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setFieldError("No microphone was detected. Check that a microphone is connected and enabled.");
      } else {
        setFieldError("Could not access the microphone. Please try again or type your question.");
      }
      return;
    }

    const candidates = [
      { mime: "audio/webm;codecs=opus", format: "webm" as const },
      { mime: "audio/webm", format: "webm" as const },
      { mime: "audio/mp4", format: "mp4" as const },
      { mime: "audio/ogg;codecs=opus", format: "ogg" as const },
    ];
    const picked = candidates.find(
      (c) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(c.mime),
    );

    let recorder: MediaRecorder;
    try {
      recorder = picked ? new MediaRecorder(stream, { mimeType: picked.mime }) : new MediaRecorder(stream);
    } catch {
      for (const track of stream.getTracks()) track.stop();
      setFieldError("Your browser could not start audio recording. Please type your question.");
      return;
    }

    streamRef.current = stream;
    recorderRef.current = recorder;
    chunksRef.current = [];

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };

    recorder.onstop = async () => {
      const format = picked?.format ?? (recorder.mimeType.includes("mp4") ? "mp4" : recorder.mimeType.includes("ogg") ? "ogg" : "webm");
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || `audio/${format}` });
      chunksRef.current = [];
      releaseRecorder();
      setListening(false);

      if (blob.size < 256) return;

      setTranscribing(true);
      try {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const base64 = btoa(binary);

        const response = await fetch("/api/transcribe", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ audio: base64, format }),
        });

        const data = (await response.json().catch(() => null)) as { text?: string; error?: string } | null;
        if (!response.ok) {
          setFieldError(data?.error ?? "Could not transcribe audio. Please try again or type your question.");
          return;
        }

        const spoken = (data?.text ?? "").trim();
        if (spoken.length === 0) {
          setFieldError("No speech was detected in that recording. Please try again.");
          return;
        }

        setQuestion((current) => {
          const existing = current.trim();
          const combined = existing.length > 0 ? `${existing} ${spoken}` : spoken;
          return combined.slice(0, MAX_QUESTION_LENGTH);
        });
        setFieldError(null);
        inputRef.current?.focus();
      } catch {
        setFieldError("Could not transcribe audio. Please try again or type your question.");
      } finally {
        setTranscribing(false);
      }
    };

    setListening(true);
    recorder.start();
    // Auto-stop after 25 seconds to stay well within the upload size cap.
    recordTimerRef.current = setTimeout(() => {
      if (recorder.state !== "inactive") recorder.stop();
    }, 25_000);
  }, [listening, releaseRecorder, stopListening, transcribing]);

  // Close the custom edition menu on outside click or Escape.
  useEffect(() => {
    if (!editionMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (editionMenuRef.current && !editionMenuRef.current.contains(event.target as Node)) {
        setEditionMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setEditionMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [editionMenuOpen]);

  /*
    Grow the field with the question, up to a cap. A two-row box with an inner scrollbar
    hides the start of a long question while the reader is still typing it, which is the
    one moment they need to see all of it. Past the cap the box scrolls, so the composer
    cannot swallow the thread.
  */
  useEffect(() => {
    const node = inputRef.current;
    if (node === null) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 180)}px`;
  }, [question]);

  /*
    Follow the newest message. `turns` is a new array on every append and every settle,
    so this runs when a question is asked and again when its answer lands — which is the
    moment the thread actually grew. Reduced motion turns the glide into a jump.
  */
  useEffect(() => {
    turnsRef.current = turns;
    const node = viewportRef.current;
    if (node === null) return;
    const reduceMotion =
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches) ||
      document.documentElement.dataset.a11yMotion === "reduce";
    const top = node.scrollHeight;
    if (typeof node.scrollTo === "function") {
      try {
        node.scrollTo({ top, behavior: reduceMotion ? "auto" : "smooth" });
        return;
      } catch {
        // Fall through to the property assignment below.
      }
    }
    node.scrollTop = top;
  }, [turns]);

  /**
   * Sends one question and settles the turn it belongs to.
   *
   * `existingId` is how a retry works: the same bubble is put back into its working
   * state and updated in place, rather than being deleted and appended again. That
   * matters because the guards below can refuse before a request is made, and a reader
   * whose retry bounced would otherwise have watched their question disappear.
   */
  const ask = useCallback(
    async (rawQuestion: string, scope: Edition, existingId?: number) => {
      const asked = rawQuestion.trim();
      const id = existingId ?? nextTurnId.current;

      const refuse = (message: string) => {
        if (existingId === undefined) {
          setFieldError(message);
          inputRef.current?.focus();
          return;
        }
        setTurns((current) =>
          current.map((turn) =>
            turn.id === id ? { ...turn, status: "error", answer: null, errorMessage: message } : turn,
          ),
        );
      };

      if (asked.length < MIN_QUESTION_LENGTH) {
        refuse(TOO_SHORT);
        return;
      }
      if (turnstileSiteKey !== undefined && turnstileToken === null) {
        refuse(CHECK_PENDING);
        return;
      }

      if (existingId === undefined) nextTurnId.current += 1;
      stopListening();
      const token = turnstileToken;
      busyRef.current = true;
      setFieldError(null);
      setTurns((current) =>
        existingId === undefined
          ? [
              ...current,
              { id, question: asked, edition: scope, status: "loading", answer: null, errorMessage: null },
            ]
          : current.map((turn) =>
              turn.id === id ? { ...turn, status: "loading", answer: null, errorMessage: null } : turn,
            ),
      );
      // A token is spent whether or not the request succeeds, so it is dropped now
      // rather than being reused by the next attempt.
      setTurnstileToken(null);

      const settle = (patch: Partial<Pick<Turn, "status" | "answer" | "errorMessage">>) => {
        setTurns((current) => current.map((turn) => (turn.id === id ? { ...turn, ...patch } : turn)));
      };

      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;

      /*
        The prior turns for this question, from the thread as it stood before this
        question was appended.
      */
      const history = buildHistory(turnsRef.current);

      try {
        const response = await fetch("/api/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: asked,
            edition: scope,
            ...(history.length === 0 ? {} : { history }),
            ...(token === null ? {} : { turnstileToken: token }),
          }),
          signal: controller.signal,
        });

        const payload: unknown = await response.json().catch(() => null);

        /*
          A well-formed body wins over the status code. The route answers a refusal with a
          200, but it also uses `503` for the two cases where the service itself is missing
          or broken — and those bodies are refusals too, with a reason and a message
          written for a reader. Treating `!response.ok` first would throw that away and
          replace "not configured on this deployment" with a generic apology.
        */
        if (isAskAnswer(payload)) {
          settle({
            status: payload.refusal === null ? "answered" : "refused",
            answer: payload,
            errorMessage: null,
          });
          return;
        }

        if (!response.ok) {
          // No usable body, so the route's own message is the next best thing: it is
          // still written for a reader. A bare status code is not.
          const message =
            typeof payload === "object" && payload !== null && typeof (payload as { error?: unknown }).error === "string"
              ? (payload as { error: string }).error
              : "The guide could not answer that just now. Please try again.";
          settle({ status: "error", answer: null, errorMessage: message });
          return;
        }

        settle({
          status: "error",
          answer: null,
          errorMessage: "The guide returned something unexpected. Please try again.",
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        settle({
          status: "error",
          answer: null,
          errorMessage: "The guide could not be reached. Check your connection and try again.",
        });
      } finally {
        /*
          The guard is released only by the request that still owns the slot. A request
          superseded by New chat or by a newer question must not clear a guard that the
          newer one has set, and must not reset the Turnstile widget the reader is now
          looking at.
        */
        const isCurrent = requestRef.current === controller;
        if (isCurrent) {
          busyRef.current = false;
          requestRef.current = null;
          // The token was spent by the request that carried it, so a fresh widget is what
          // gives the next question a token at all.
          if (token !== null && turnstileSiteKey !== undefined) {
            setTurnstileRound((round) => round + 1);
          }
        }
      }
    },
    [turnstileSiteKey, turnstileToken],
  );

  const send = useCallback(() => {
    const asked = question.trim();
    // The ref, not `pending`: see its declaration. Two fast Enter presses would otherwise
    // both pass a state-derived check in the same tick.
    if (busyRef.current || pending) return;
    // Enter on an empty box does nothing. Telling a reader off for pressing Enter in an
    // empty field is noise; the button is disabled in that state for the same reason.
    if (asked.length === 0) return;
    // The box is only cleared once the question is on its way, so a guard message below
    // leaves the text where the reader can act on it.
    if (asked.length < MIN_QUESTION_LENGTH) {
      setFieldError(TOO_SHORT);
      inputRef.current?.focus();
      return;
    }
    if (turnstileSiteKey !== undefined && turnstileToken === null) {
      setFieldError(CHECK_PENDING);
      inputRef.current?.focus();
      return;
    }
    setFieldError(null);
    setQuestion("");
    void ask(asked, edition);
    inputRef.current?.focus();
  }, [ask, edition, pending, question, turnstileSiteKey, turnstileToken]);

  /*
    A starter is the reader saying "ask that". Where the deployment needs no challenge,
    or has already produced a token, it is sent immediately — that is what a real chat
    does. Otherwise it fills the box and takes focus, so the reader can finish the
    thought or press Ask once the check completes.
  */
  const chooseStarter = useCallback(
    (starter: string) => {
      if (busyRef.current || pending) return;
      if (verificationReady) {
        setQuestion("");
        void ask(starter, edition);
        return;
      }
      setQuestion(starter);
      setFieldError(null);
      inputRef.current?.focus();
    },
    [ask, edition, pending, verificationReady],
  );

  const retry = useCallback(
    (turn: Turn) => {
      if (busyRef.current || pending) return;
      void ask(turn.question, turn.edition, turn.id);
    },
    [ask, pending],
  );

  const startNewChat = useCallback(() => {
    requestRef.current?.abort();
    // Cleared so the aborted request's `finally` can see it is no longer current and
    // leaves the fresh Turnstile widget and the in-flight guard alone. The guard is
    // released here, because that `finally` will not release it.
    requestRef.current = null;
    busyRef.current = false;
    setTurns([]);
    setQuestion("");
    setFieldError(null);
    setTurnstileToken(null);
    if (turnstileSiteKey !== undefined) setTurnstileRound((round) => round + 1);
    inputRef.current?.focus();
  }, [turnstileSiteKey]);

  /*
    The single announcement channel, and it covers the working state as well as the
    outcome. It is a persistent node rather than something rendered with the bubble,
    because a live region that arrives already containing text is not announced.
  */
  const announcement =
    lastTurn === undefined
      ? ""
      : lastTurn.status === "loading"
        ? "Reading the guide."
        : lastTurn.status === "error" || lastTurn.answer === null
          ? ""
          : lastTurn.answer.refusal === null
            ? "The guide has answered."
            : `The guide could not answer this one: ${refusalLabel(lastTurn.answer.refusal.reason)}.`;

  return (
    <section className="tml-ai-chat" aria-labelledby={headingId}>
      <header className="tml-ai-chat__head">
        <div className="tml-ai-chat__identity">
          <span className="tml-ai-chat__mark" aria-hidden="true" />
          <h2 id={headingId} className="tml-ai-chat__name">
            TMLGuide Assistant
          </h2>
          <span className="tml-ai-chat__badge">{editionLabel}</span>
        </div>
        {turns.length === 0 ? null : (
          <button type="button" className="tml-ai-chat__new" onClick={startNewChat}>
            New chat
          </button>
        )}
      </header>

      {/*
        The one live region. It is empty until something is worth saying, so the first
        change is what a screen reader hears.
      */}
      <p role="status" aria-live="polite" className="tml-ai-sr-only">
        {announcement}
      </p>

      <div
        className="tml-ai-chat__viewport"
        ref={viewportRef}
        role="group"
        aria-label="Conversation"
        /*
          Focusable only once there is a thread. On an empty state the region holds four
          buttons, all reachable on their own, so a tab stop on the container would be a
          stop with nothing to do. With messages it is a scroll container, and a keyboard
          user needs to be able to reach it to scroll.
        */
        tabIndex={turns.length === 0 ? undefined : 0}
        data-empty={turns.length === 0 ? "true" : "false"}
      >
        {turns.length === 0 ? (
          <ChatWelcome onChoose={chooseStarter} disabled={pending} />
        ) : (
          <ol className="tml-ai-thread" role="list">
            {turns.map((turn) => (
              <Fragment key={turn.id}>
                <li className="tml-ai-msg tml-ai-msg--user">
                  <p className="tml-ai-msg__bubble">
                    <span className="tml-ai-sr-only">You asked: </span>
                    {turn.question}
                  </p>
                </li>
                <li className="tml-ai-msg tml-ai-msg--assistant">
                  <AssistantMessage turn={turn} onRetry={retry} />
                </li>
              </Fragment>
            ))}
          </ol>
        )}
      </div>

      <form
        className="tml-ai-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        noValidate
      >
        <div className="tml-ai-composer__shell">
          <label className="tml-ai-sr-only" htmlFor={fieldId}>
            Your question
          </label>
          <textarea
            ref={inputRef}
            id={fieldId}
            className="tml-ai-composer__input"
            name="question"
            rows={2}
            maxLength={MAX_QUESTION_LENGTH}
            value={question}
            placeholder={
              listening
                ? "Recording… click the mic again to transcribe"
                : transcribing
                  ? "Transcribing…"
                  : "Ask about Belgium, Winter or Brasil tickets, DreamVille, dates..."
            }
            aria-describedby={`${hintId} ${counterId}${fieldError === null ? "" : ` ${errorId}`}`}
            aria-invalid={fieldError === null ? undefined : true}
            onChange={(event) => {
              setQuestion(event.target.value);
              if (fieldError !== null) setFieldError(null);
            }}
            onKeyDown={(event) => {
              // Enter sends; Shift+Enter is a new line. `isComposing` keeps Enter from
              // submitting while an input method is still building a character.
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              send();
            }}
          />
          <div className="tml-ai-composer__actions">
            <div className="tml-ai-edition-picker" ref={editionMenuRef}>
              <button
                type="button"
                id={editionLabelId}
                className="tml-ai-edition-trigger"
                aria-label={`Edition: ${editionLabel}`}
                aria-haspopup="listbox"
                aria-expanded={editionMenuOpen}
                onClick={() => setEditionMenuOpen((open) => !open)}
              >
                <span>{editionLabel}</span>
                <svg
                  className="tml-ai-edition-chevron"
                  data-open={editionMenuOpen ? "true" : "false"}
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              {editionMenuOpen ? (
                <ul
                  className="tml-ai-edition-menu"
                  role="listbox"
                  aria-label="Edition"
                >
                  {EDITION_OPTIONS.map((option) => {
                    const selected = edition === option.value;
                    return (
                      <li key={option.value} role="none">
                        <button
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="tml-ai-edition-option"
                          onClick={() => {
                            setEdition(option.value);
                            setEditionMenuOpen(false);
                          }}
                        >
                          <span>{option.label}</span>
                          {selected ? (
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                              focusable="false"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
            {speechSupported ? (
              <button
                type="button"
                className="tml-ai-mic"
                data-listening={listening ? "true" : "false"}
                aria-pressed={listening}
                aria-label={transcribing ? "Transcribing voice input" : listening ? "Stop recording and transcribe" : "Speak your question"}
                title={transcribing ? "Transcribing…" : listening ? "Click to stop and transcribe" : "Speak your question"}
                disabled={pending || transcribing}
                onClick={() => void toggleListening()}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" x2="12" y1="19" y2="22" />
                </svg>
              </button>
            ) : null}
            <button
              type="submit"
              className="tml-ai-send"
              disabled={!canSend}
              aria-label={pending ? "Reading the guide" : "Ask the guide"}
            >
              <span>{pending ? "Reading" : "Ask"}</span>
              <svg
                className="tml-ai-send__arrow"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M12 19V5M12 5l-6 6M12 5l6 6" />
              </svg>
            </button>
          </div>
        </div>

        <div className="tml-ai-composer__foot">
          <p id={hintId} className="tml-ai-composer__hint">
            Enter to send · Shift+Enter for new line
          </p>
          <p
            id={counterId}
            className="tml-ai-composer__count"
            data-near={nearLimit ? "true" : "false"}
            aria-live="off"
          >
            {question.length} / {MAX_QUESTION_LENGTH}
          </p>
        </div>

        {fieldError === null ? null : (
          <p id={errorId} className="tml-ai-error" role="alert">
            {fieldError}
          </p>
        )}

        {turnstileSiteKey === undefined ? null : (
          <div className="tml-ai-composer__verify">
            <TurnstileWidget
              key={turnstileRound}
              siteKey={turnstileSiteKey}
              onToken={setTurnstileToken}
            />
          </div>
        )}
      </form>
    </section>
  );
}

/** The empty state: who the guide is, and four questions that are worth asking. */
function ChatWelcome({
  onChoose,
  disabled,
}: {
  readonly onChoose: (starter: string) => void;
  readonly disabled: boolean;
}) {
  return (
    <div className="tml-ai-empty">
      <p className="tml-ai-empty__greeting">Ask about tickets, dates or DreamVille</p>
      <p className="tml-ai-empty__lede">
        Verified answers from checked Tomorrowland records — with official sources beside every claim.
      </p>
      <ul className="tml-ai-starters" role="list">
        {STARTER_QUESTIONS.map((starter) => (
          <li key={starter}>
            <button
              type="button"
              className="tml-ai-starter"
              disabled={disabled}
              onClick={() => onChoose(starter)}
            >
              <span className="tml-ai-starter__text">{starter}</span>
              <svg
                className="tml-ai-starter__arrow"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Strip noisy inline `[1]`, `[1], [2], [3]` markers while preserving line breaks. */
function cleanInlineCitations(text: string): string {
  return text
    .replace(/[ \t]*\[\d+\](?:[ \t]*,[ \t]*\[\d+\])*/g, "")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Safely renders basic inline Markdown (`**bold**` and `*italic*`) as React elements.
 * Never uses `dangerouslySetInnerHTML`, so any HTML tags remain escaped plain text.
 */
function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /\*\*([^*]+?)\*\*|\*([^*\n]+?)\*/g;
  let lastIndex = 0;
  let key = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    if (match[1] !== undefined) {
      nodes.push(<strong key={`b-${key}`}>{match[1]}</strong>);
    } else if (match[2] !== undefined) {
      nodes.push(<em key={`i-${key}`}>{match[2]}</em>);
    }
    key += 1;
    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/**
 * Splits cleaned answer text into structured paragraphs and bullet lists using pure React nodes.
 */
function renderAnswerBlocks(text: string): React.ReactNode[] {
  // Normalise any inline bullet glued after a colon (e.g. "include: * **Pizza:**") onto its own line.
  const normalised = text.replace(/:\s+([*\-•]\s+\*\*)/g, ":\n$1");
  const lines = normalised.split(/\r?\n/);

  const blocks: React.ReactNode[] = [];
  let paraLines: string[] = [];
  let listItems: string[] = [];
  let key = 0;

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const joined = paraLines.join("\n").trim();
    if (joined.length > 0) {
      blocks.push(
        <p key={`p-${key}`} className="tml-ai-msg__para">
          {renderInlineMarkdown(joined)}
        </p>,
      );
      key += 1;
    }
    paraLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`ul-${key}`} className="tml-ai-msg__list">
        {listItems.map((item, idx) => (
          <li key={idx} className="tml-ai-msg__list-item">
            {renderInlineMarkdown(item)}
          </li>
        ))}
      </ul>,
    );
    key += 1;
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      flushPara();
      flushList();
      continue;
    }

    const bulletMatch = /^(?:[*\-•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bulletMatch?.[1] !== undefined) {
      flushPara();
      listItems.push(bulletMatch[1].trim());
    } else {
      flushList();
      paraLines.push(line);
    }
  }

  flushPara();
  flushList();
  return blocks;
}

/** Deduplicate citations by official URL so the same source page is only shown once. */
function dedupeCitations(citations: readonly AskCitation[]): AskCitation[] {
  const seen = new Map<string, AskCitation>();
  for (const cite of citations) {
    const key = cite.sourceUrl.trim();
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, cite);
    } else if (cite.live && !existing.live) {
      seen.set(key, { ...existing, live: true });
    }
  }
  return Array.from(seen.values()).map((cite, idx) => ({ ...cite, index: idx + 1 }));
}

/** One assistant bubble: thinking, answer, refusal or error. */
function AssistantMessage({ turn, onRetry }: { readonly turn: Turn; readonly onRetry: (turn: Turn) => void }) {
  // Per-instance, so two of these can never produce the same citation-label id.
  const citesLabelId = useId();

  if (turn.status === "loading") {
    /*
      Not a live region: the hidden status region above already says "Reading the guide",
      and a polite region that appears with its text already inside is not announced.
      The dots are decorative, so they are hidden and only the word is read.
    */
    return (
      <div className="tml-ai-msg__bubble tml-ai-thinking-bubble">
        <span className="tml-ai-thinking" aria-hidden="true">
          <span className="tml-ai-thinking__dot" />
          <span className="tml-ai-thinking__dot" />
          <span className="tml-ai-thinking__dot" />
        </span>
        Reading the guide
      </div>
    );
  }

  if (turn.status === "error") {
    return (
      <div className="tml-ai-msg__bubble tml-ai-msg__bubble--error" role="alert">
        <p className="tml-ai-errorcard__title">That question was not answered</p>
        <p className="tml-ai-errorcard__body">{turn.errorMessage}</p>
        <p className="tml-ai-errorcard__note">
          Nothing was stored. You can try again, or read the same facts in the{" "}
          <Link href="/guides">guides</Link>.
        </p>
        <button type="button" className="tml-ai-retry" onClick={() => onRetry(turn)}>
          Try again
        </button>
      </div>
    );
  }

  const answer = turn.answer;
  if (answer === null) return null;

  const refusal = answer.refusal;
  const checkedDate = formatCheckedDate(answer.lastVerified);
  const uniqueCitations = dedupeCitations(answer.citations);

  return (
    <div className="tml-ai-msg__bubble">
      <span className="tml-ai-sr-only">The guide replied: </span>

      {refusal === null ? (
        renderAnswerBlocks(cleanInlineCitations(answer.answer))
      ) : (
        <div className="tml-ai-refusal">
          <p className="tml-ai-refusal__title">{refusalLabel(refusal.reason)}</p>
          <p className="tml-ai-refusal__message">{refusal.message}</p>
        </div>
      )}

      {uniqueCitations.length === 0 ? null : (
        <div className="tml-ai-cites">
          <p className="tml-ai-cites__label" id={citesLabelId}>
            Citations
          </p>
          <ul className="tml-ai-cites__list" role="list" aria-labelledby={citesLabelId}>
            {uniqueCitations.map((citation) => {
              const date = formatCheckedDate(citation.lastVerified);
              return (
                <li key={`${citation.index}-${citation.sourceUrl}`} className="tml-ai-cite">
                  <span className="tml-ai-cite__index" aria-hidden="true">
                    {citation.index}
                  </span>
                  <span className="tml-ai-cite__text">
                    <a
                      className="tml-ai-cite__link"
                      href={citation.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {citation.sourceTitle}
                    </a>
                    <span className="tml-ai-cite__meta">
                      {date === null ? "Check date unavailable" : `Checked ${date}`}
                      {citation.live ? <span className="tml-ai-cite__live">Read just now</span> : null}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {checkedDate === null ? null : (
        <p className="tml-ai-msg__verified">
          Last verified <time dateTime={answer.lastVerified ?? undefined}>{checkedDate}</time>
        </p>
      )}

      {refusal === null ? (
        <p className="tml-ai-msg__model">Answered by {answer.model}</p>
      ) : null}
    </div>
  );
}

/** A short heading for each refusal reason, so the panel never says "Error". */
export function refusalLabel(reason: string): string {
  switch (reason) {
    case "no-sources":
      return "No verified answer";
    case "not-published":
      return "Not published";
    case "out-of-scope":
      return "Outside what this guide covers";
    case "spend-cap":
      return "Monthly limit reached";
    case "provider-unavailable":
      return "Service unavailable";
    case "unconfigured":
      return "Not switched on here";
    case "prompt-injection":
      return "Instruction refused";
    default:
      return "Not answered";
  }
}
