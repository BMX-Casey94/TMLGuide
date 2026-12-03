/**
 * The answer pipeline.
 *
 * One function, called by `/api/ask` and by the evaluation runner, so the thing
 * the tests measure is the thing a reader gets. The order is deliberate and each
 * step is cheaper than the next:
 *
 * 1. Pre-check. Deterministic, free, and refuses an injection or a prohibited
 *    request before a penny is reserved.
 * 2. Retrieve. Verified `src/data/**` records only, with an optional pgvector
 *    attempt when that is configured and healthy.
 * 3. Decide. Nothing above the relevance floor means a refusal with links, not a
 *    guess. This is the single most important branch in the feature.
 * 4. Reserve budget. Before the provider is called, never after.
 * 5. Call the provider. A failure is a refund plus a typed refusal.
 * 6. Validate. Length, URLs and every currency amount are checked against the
 *    passages; a failure degrades to a refusal rather than showing bad text.
 * 7. Assemble citations. From the passages we supplied, never from the model.
 *
 * Nothing here writes a transcript. The question, the passages and the answer
 * live in this function's stack frame and are gone when it returns.
 */

import {
  type Edition,
  type KnowledgeChunk,
  type ScoredChunk,
  DEFAULT_TOP_K,
  formatDateRange,
  getKnowledgeBase,
  namedEditions,
  retrieve,
  tokenise,
  type VectorRetriever,
} from "./knowledge";
import { fetchExcerpt, permittedTarget } from "./live-fetch";
import {
  MAX_QUESTION_CHARS,
  REFUSAL_COPY,
  type ConversationTurn,
  type PreCheckReason,
  type RefusalReason,
  type SuppliedPassage,
  MAX_HISTORY_TURN_CHARS,
  buildMessages,
  buildQueryRewriteMessages,
  isOutOfScope,
  preCheck,
  trimHistoryWindow,
  validateAnswer,
} from "./prompt";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  type AiProvider,
  estimateMessageTokens,
} from "./provider";
import type { SpendLedger } from "./spend-cap";

/** One citation as the reader sees it. */
export interface Citation {
  readonly index: number;
  readonly sourceUrl: string;
  readonly sourceTitle: string;
  readonly lastVerified: string;
  /** True when this citation came from a live read of the official page. */
  readonly live: boolean;
}

/** A refusal is a successful outcome, not an error. */
export interface Refusal {
  readonly reason: RefusalReason;
  readonly message: string;
}

export interface AskResult {
  /** Presented answer text. Empty when {@link refusal} is set. */
  readonly answer: string;
  readonly citations: readonly Citation[];
  /** Oldest verification date among the citations, or null with no citations. */
  readonly lastVerified: string | null;
  readonly refusal: Refusal | null;
  /** The model that produced the text, or the configured model on a refusal. */
  readonly model: string;
  /** Which adapter answered. For an operator log, not for display. */
  readonly provider: string;
  /** Cost of this answer in pence, reconciled. 0 on a pre-call refusal. */
  readonly costPence: number;
}

export interface AskDeps {
  readonly provider: AiProvider;
  readonly ledger: SpendLedger;
  readonly vectors?: VectorRetriever | null;
  /** Injected for tests; production uses the module default. */
  readonly retrieveImpl?: typeof retrieve;
  /** Injected for tests; production uses {@link fetchExcerpt}. */
  readonly fetchImpl?: typeof fetchExcerpt;
  /** Whether a live read may be attempted. Defaults to true. */
  readonly allowLiveFetch?: boolean;
  /** Whether an LLM query rewrite may be attempted on weak or empty lexical matches. Defaults to true. */
  readonly allowQueryRewrite?: boolean;
  readonly now?: () => Date;
}

export interface AskOptions {
  readonly question: string;
  readonly edition?: Edition;
  readonly requestId: string;
  readonly signal?: AbortSignal;
  /**
   * Earlier turns, oldest first, as the browser supplied them.
   *
   * Untrusted: used to resolve what a follow-up refers to and to keep the edition
   * sticky, and never used as evidence. The prompt renders them inside their own
   * delimiter and the system prompt calls them context that cannot override a rule
   * or a passage.
   */
  readonly history?: readonly ConversationTurn[];
}

/**
 * The relevance score below which a live read becomes worth attempting.
 *
 * Above it, the verified data has a good match and the live page adds nothing but
 * latency and a compliance question. Below it, the guide's records are a poor fit
 * and one allow-listed page is the only permitted way to answer.
 */
export const LIVE_FETCH_SCORE_CEILING = 6;

/**
 * Number of verified passages handed to the model for answer synthesis.
 * Wider than `DEFAULT_TOP_K` (6) so the LLM can connect related facts across
 * records while `trimPassages` still enforces `MAX_CONTEXT_TOKENS`.
 */
export const ANSWER_TOP_K = 8;

/** Output token cap for the lightweight LLM query-rewrite step. */
export const QUERY_REWRITE_MAX_TOKENS = 120;

/** Longest context passed to the model, in tokens. Above this, passages are dropped. */
export const MAX_CONTEXT_TOKENS = 6000;

/** The oldest of a set of ISO dates, which is the honest "as fresh as" claim. */
export function oldestDate(dates: readonly string[]): string | null {
  const usable = dates.filter((date) => /^\d{4}-\d{2}-\d{2}/.test(date));
  if (usable.length === 0) return null;
  return usable.reduce((oldest, date) => (date < oldest ? date : oldest));
}

/**
 * Extracts the citation indices a model used.
 *
 * `[1]`, `[2,3]` and `[1][2]` all occur in practice. An index outside the
 * supplied range is dropped rather than clamped: a `[7]` when four passages were
 * sent is a hallucinated citation, and silently showing passage 4 instead would
 * attribute a claim to the wrong record.
 */
export function citedIndices(text: string, available: number): number[] {
  const found = new Set<number>();
  for (const match of text.matchAll(/\[([\d,\s]+)\]/g)) {
    const inner = match[1] ?? "";
    for (const part of inner.split(",")) {
      const index = Number.parseInt(part.trim(), 10);
      if (Number.isInteger(index) && index >= 1 && index <= available) found.add(index);
    }
  }
  return [...found].sort((left, right) => left - right);
}

/**
 * Strips citation markers the model invented.
 *
 * A `[9]` with four passages is removed from the visible answer, because a reader
 * clicking a number that does not exist loses trust in the ones that do.
 */
export function stripInvalidCitations(text: string, available: number): string {
  return text.replace(/\[([\d,\s]+)\]/g, (whole, inner: string) => {
    const valid = inner
      .split(",")
      .map((part) => part.trim())
      .filter((part) => {
        const index = Number.parseInt(part, 10);
        return Number.isInteger(index) && index >= 1 && index <= available;
      });
    return valid.length === 0 ? "" : `[${valid.join(",")}]`;
  }).replace(/[ \t]+([.,;:])/g, "$1").replace(/[ \t]{2,}/g, " ").trim();
}

/** Turns a scored record into the passage shape the prompt needs. */
function toPassage(chunk: KnowledgeChunk, index: number, live: boolean): SuppliedPassage {
  return {
    index,
    id: chunk.id,
    title: chunk.title,
    text: chunk.content,
    sourceUrl: chunk.sourceUrl,
    sourceTitle: chunk.sourceTitle,
    lastVerified: chunk.lastVerified,
    live,
  };
}

/**
 * Trims passages to a token budget.
 *
 * The route trims rather than the adapter truncating, because a silent truncation
 * at the provider is how a confident answer gets built from half a record. The
 * first passage is always kept, so a single very long record still reaches the
 * model.
 */
export function trimPassages(passages: readonly SuppliedPassage[], budgetTokens: number): SuppliedPassage[] {
  const kept: SuppliedPassage[] = [];
  let used = 0;
  for (const passage of passages) {
    const cost = estimateMessageTokens([{ role: "user", content: passage.text }]);
    if (kept.length > 0 && used + cost > budgetTokens) break;
    kept.push(passage);
    used += cost;
  }
  return kept;
}

/** The question as it is safe to pass: control characters removed, length capped. */
export function sanitiseQuestion(question: string): string {
  return question
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUESTION_CHARS);
}

/**
 * The prior turns as it is safe to use them: control characters removed, each turn
 * capped, and a role that is neither `user` nor `assistant` dropped.
 *
 * The cap is applied here as well as in the route's schema because this function is
 * also called by the evaluation runner, which does not go through Zod. A caller that
 * bypasses the route must not be able to hand the prompt an unbounded transcript.
 *
 * A turn is not filtered for content. Filtering would be a second, invisible rule
 * that drops context the reader can still see in their thread, and the prompt
 * already renders every turn inside a neutralised delimiter that the system prompt
 * calls untrusted. Layering a content filter on top would trade a predictable
 * behaviour for an unpredictable one.
 */
export function sanitiseHistory(
  history: readonly ConversationTurn[] | undefined,
): ConversationTurn[] {
  const out: ConversationTurn[] = [];
  for (const turn of history ?? []) {
    if (turn.role !== "user" && turn.role !== "assistant") continue;
    if (typeof turn.content !== "string") continue;
    const content = turn.content
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_HISTORY_TURN_CHARS);
    if (content.length === 0) continue;
    out.push({ role: turn.role, content });
  }
  /*
    Trimmed with the same function the prompt uses, so context inference and the
    rendered block reason over exactly the same turns. Two different windows would
    let a sticky edition come from a turn the model never saw.
  */
  return trimHistoryWindow(out);
}

/* -------------------------------------------------------------------------- */
/* Conversation context                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Phrases that make a question depend on the previous turn.
 *
 * The lexical retriever scores "Which day?" against every record containing "day",
 * which is most of them, so a follow-up has to be joined to the question it follows.
 *
 * A cue is a word that points at something already said — a demonstrative, an ordinal
 * without a noun, or an interrogative whose object is missing. "How much is it" is
 * here; "how much is a day pass" is not, because "a day pass" is the object and the
 * question stands on its own. Treating every "how much" as a follow-up would dilute a
 * self-contained price question with the previous turn's vocabulary, which is how a
 * question about a locker gets answered from the day-pass record.
 */
const FOLLOW_UP_CUES: readonly RegExp[] = [
  /^(?:and|also|so|but|then|plus)\b/i,
  /\bwhat\s+about\b/i,
  /\bhow\s+about\b/i,
  /\bwhat\s+(?:if|of)\b/i,
  /\bwhich\s+(?:day|weekend|one|ticket|pass|edition|year|option|package|of\s+those)\b/i,
  /\bthat(?:'s|’s|\s+is)\b/i,
  /\bthose\b/i,
  /\bthem\b/i,
  /\bthe\s+same\s+(?:price|deal|rate|cost|as|ticket)\b/i,
  /\bmore\s+about\b/i,
  /\bhow\s+much\s+(?:is|are|was|does|do)\s+(?:it|that|this|they|those)\b/i,
  /\bhow\s+(?:long|many|far|early|late)\s+(?:is|are|does|do)\s+(?:it|that|this|they|those)\b/i,
  /\bwhen\s+(?:is|are|does|do)\s+(?:it|that|this|they|those)\b/i,
  /\bwhere\s+(?:is|are|does|do)\s+(?:it|that|this|they|those)\b/i,
  /\bwhat\s+time\s+(?:is|are|does|do)\s+(?:it|that|this|they|those)\b/i,
];

/**
 * The word count at or below which a question carries too little subject to stand
 * alone, and so is treated as a follow-up.
 *
 * Counted over every word, not over content words. Content words are the right
 * measure of *meaning* and the wrong measure of *completeness*: "How much is a day
 * pass?" has six words but only two of them survive stopword removal, and it is a
 * complete question. "Which day?" has two words and is not.
 */
const SHORT_QUESTION_WORDS = 3;

/**
 * The longest question a cue can make a follow-up.
 *
 * Past this length a question has a subject of its own, and appending the previous
 * turn mostly adds vocabulary that competes with it.
 */
const MAX_FOLLOW_UP_WORDS = 8;

/** Words in a question, ignoring punctuation. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/**
 * True when the question cannot be retrieved well without the previous turn.
 *
 * Four rules, in order:
 *
 * 1. A correction is always a continuation. "That's for Winter, we were talking
 *    about Belgium" has nothing of its own to retrieve — its whole meaning is "the
 *    thing we were discussing, but in Belgium" — so the prior questions come with it
 *    and the edition filter drops the records it disowned.
 * 2. Three words or fewer. There is not enough subject in the question for a keyword
 *    search to find anything specific.
 * 3. A question that names its own edition is anchored, and is left alone. "And what
 *    about Belgium day pass prices?" has a subject and a scope; the previous turn's
 *    vocabulary would only compete with them.
 * 4. A cue, up to eight words: "And what about the DreamVille package prices?" defers
 *    to something already said even though it is a full sentence.
 */
export function isFollowUpQuestion(question: string): boolean {
  const trimmed = question.trim();
  if (trimmed.length === 0) return false;
  if (correctedEdition(trimmed) !== null) return true;
  const words = wordCount(trimmed);
  if (words <= SHORT_QUESTION_WORDS) return true;
  if (words > MAX_FOLLOW_UP_WORDS) return false;
  if (namedEditions(trimmed).length > 0) return false;
  return FOLLOW_UP_CUES.some((pattern) => pattern.test(trimmed));
}

/**
 * Stems that state what kind of answer is wanted, not what it is about.
 *
 * "How much", "which day", "what time" and "where is it" carry no subject: the only
 * thing that tells a retriever what they refer to is the previous turn. "Lockers",
 * "showers", "deposit" and "parking" do carry one, and are handled badly by
 * enrichment — measured on this corpus, appending the prior turn to "How much are
 * lockers?" pulled the day-pass records above the locker records, because the
 * prior question's vocabulary outscored the one word the reader actually wrote.
 *
 * Written in the form {@link tokenise} produces, which is stemmed: `-s` is dropped
 * from plurals, so "charges" is `charge` and "reais" is `reai`. A word listed in its
 * unstemmed form would silently never match, so each entry here is the stem.
 */
const ASK_TERMS: ReadonlySet<string> = new Set([
  "price", "cost", "fee", "worth", "expensive", "cheap", "cheaper", "charge", "total",
  "day", "date", "time", "long", "length", "duration", "often",
  "open", "close", "start", "end", "begin",
  "limit", "available", "availability", "sold", "sell", "free", "include",
]);

/**
 * Edition and venue names scope the search; they are not a subject of their own.
 *
 * "And what about Belgium day pass prices?" names an edition and a subject, so it
 * is anchored. "What about Winter?" names only a scope, so it needs the thread to
 * know what is being asked about Winter.
 *
 * DreamVille is deliberately absent. It is a place, and therefore a subject: "What
 * about DreamVille?" retrieves the DreamVille records on its own, and pulling the
 * previous turn's vocabulary in would only compete with the one word that matters.
 */
const SCOPE_TERMS: ReadonlySet<string> = new Set([
  "belgium", "belgian", "boom", "deschorre", "schorre",
  "winter", "alpe", "huez", "ski", "skiing", "snow",
  "brasil", "brazil", "itu", "maeda", "reai", "sao", "paulo",
]);

/**
 * True when the question's own words name nothing a retriever could use as a subject.
 *
 * Tokenised, so filler has already gone: "Where is it?" yields no terms at all, and
 * "How much is the deposit?" yields exactly one that is a subject.
 */
function hasSubjectOfItsOwn(question: string): boolean {
  return tokenise(question).some((term) => !ASK_TERMS.has(term) && !SCOPE_TERMS.has(term));
}

/**
 * The text actually handed to a retriever.
 *
 * A follow-up is appended to the most recent one or two questions the reader asked,
 * so keyword retrieval stays on the subject the thread is about. The reader's own
 * words stay first, so their meaning is the one being matched, and the prior turns
 * only supply the subject the follow-up left out.
 *
 * Two conditions, both needed:
 *
 * 1. The question has to be a follow-up, by {@link isFollowUpQuestion}.
 * 2. It must have no subject of its own, so the prior turns add a subject rather
 *    than competing with one. A correction is the exception: "That's for Winter, we
 *    were talking about Belgium" has words of its own but no subject, and always
 *    takes the thread's subject with it.
 *
 * Only `user` turns are appended. An assistant turn is model prose the browser sent
 * back; it may be paraphrased, stale or fabricated, and it adds vocabulary without
 * adding a question.
 */
export function buildRetrievalQuery(
  question: string,
  history?: readonly ConversationTurn[],
): string {
  const trimmed = sanitiseQuestion(question);
  if (history === undefined || history.length === 0) return trimmed;
  if (!isFollowUpQuestion(trimmed)) return trimmed;

  const isCorrection = correctedEdition(trimmed) !== null;
  if (!isCorrection && hasSubjectOfItsOwn(trimmed)) return trimmed;

  const priorQuestions = history
    .filter((turn) => turn.role === "user")
    .slice(-2)
    .map((turn) => sanitiseQuestion(turn.content))
    .filter((turn) => turn.length > 0);

  if (priorQuestions.length === 0) return trimmed;
  return [trimmed, ...priorQuestions].join(" ");
}

/** "That's for Winter, we were talking about Belgium" — a correction, not a comparison. */
const CORRECTION_CUES: readonly RegExp[] = [
  /\b(?:talking|spoke|speaking|talk)\s+about\s+(?:the\s+)?(belgium|belgian|winter|brasil|brazil)\b/gi,
  /\b(?:i|we)\s+(?:meant|mean|said|asked\s+about|was\s+asking\s+about|were\s+asking\s+about|were\s+on\s+about)\s+(?:the\s+)?(belgium|belgian|winter|brasil|brazil)\b/gi,
  /\bmeant\s+(?:the\s+)?(belgium|belgian|winter|brasil|brazil)\b/gi,
  /\breferring\s+to\s+(?:the\s+)?(belgium|belgian|winter|brasil|brazil)\b/gi,
];

/**
 * "not Winter" and "not for Winter" name an edition in order to rule it out.
 *
 * Treated separately from a correction cue, because the two mean the opposite
 * thing. "That's not Winter" is the reader saying the subject is *not* Winter; a
 * pattern that returned `winter` for it would send the search to exactly the wrong
 * edition. A negated mention is therefore removed before the question's own
 * editions are read, and never returned as a correction.
 */
const NEGATED_EDITION = /\bnot\s+(?:for\s+|about\s+|in\s+)?(belgium|belgian|winter|brasil|brazil)\b/gi;

function editionFromWord(word: string): Edition {
  const lower = word.toLowerCase();
  if (lower === "winter") return "winter";
  if (lower === "brasil" || lower === "brazil") return "brasil";
  return "belgium";
}

/** The last match of a global pattern, or null. */
function lastMatch(pattern: RegExp, text: string): Edition | null {
  let found: Edition | null = null;
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) found = editionFromWord(match[1]);
  }
  return found;
}

/**
 * The edition an explicit correction in the question names, if any.
 *
 * "we were talking about Belgium", "I meant Belgium", "referring to Brasil". These
 * are the phrases that mean "the subject is this one", as opposed to a negation,
 * which says the subject is not some other one.
 */
export function correctedEdition(question: string): Edition | null {
  for (const pattern of CORRECTION_CUES) {
    const found = lastMatch(pattern, question);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The editions a question positively names, with negated mentions removed.
 *
 * "That's not Winter, we were talking about Belgium" positively names Belgium only:
 * Winter is present but ruled out. Reading Winter as named as well would make the
 * question look like a comparison and widen the search to every edition.
 */
function positiveNamedEditions(question: string): Edition[] {
  return namedEditions(question.replace(NEGATED_EDITION, " "));
}

/**
 * The edition to retrieve from, once the thread is taken into account.
 *
 * Four steps, in order:
 *
 * 1. The reader's own filter wins when they set one. Choosing an edition in the UI
 *    is a deliberate act, and a follow-up must not override it.
 * 2. A correction in the question wins over everything else. "That's for Winter,
 *    we were talking about Belgium" names two editions, so a plain reading of the
 *    question would return "all", and a follow-up reading would keep Winter — both
 *    wrong. The reader said Belgium.
 * 3. The question's own single edition, then the most recent reader question that
 *    named exactly one. This is what keeps "Which day?" on Belgium after a DreamVille
 *    question, instead of drifting to whichever edition the bare word happens to match.
 * 4. Only then the assistant's own answers, as a last resort. Reader questions are the
 *    reliable signal, so they are read first: an answer about Belgium can mention
 *    Winter in passing ("unlike Winter, ..."), and that must not be what a follow-up
 *    inherits while a reader turn saying Belgium is sitting right beside it.
 *
 * A turn naming two editions is skipped rather than resolved: an answer that
 * compared Belgium and Winter does not tell us which one the follow-up is about,
 * so the search widens to all editions and the passages decide.
 */
export function inferEditionFromContext(
  question: string,
  explicitEdition?: Edition,
  history?: readonly ConversationTurn[],
): Edition {
  if (explicitEdition !== undefined && explicitEdition !== "all") return explicitEdition;

  const correction = correctedEdition(question);
  if (correction !== null) return correction;

  const named = positiveNamedEditions(question);
  if (named.length === 1) return named[0] ?? "all";
  if (history === undefined) return "all";

  for (const role of ["user", "assistant"] as const) {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const turn = history[index];
      if (turn === undefined || turn.role !== role) continue;
      const turnNamed = positiveNamedEditions(turn.content);
      if (turnNamed.length === 1) return turnNamed[0] ?? "all";
    }
  }

  return "all";
}

/**
 * True when a question is worth a live read.
 *
 * Three conditions, all required: live fetching is allowed, the best lexical hit
 * is weak, and that hit's citation URL is on the compliance allow-list. A query
 * with no candidate at all gets no fetch, because there is nothing to tell us
 * which page to read, and guessing a URL is how a fetcher becomes a crawler.
 */
const PRICE_QUESTION_PATTERN =
  /\b(?:price|prices|pricing|cost|costs|cheapest|expensive|how\s+much|compare|fee|fees|rate|rates)\b/i;
const CURRENCY_PRESENT_PATTERN = /(?:€|R\$|£|\bpearls?\b)/i;
const RESALE_QUESTION_PATTERN =
  /\b(?:resell|resale|exchange\s+desk|refund|cancel|cancellation|scam|ticketswap|viagogo|stubhub)\b/i;
const RESALE_SOURCE_PATTERN = /exchange[- ]desk|resell|refund/i;
const ZENDESK_URL_PATTERN = /^https:\/\/(?:faq\.tomorrowland|tomorrowlandbrasil\.zendesk)\./i;

export function shouldAttemptLiveFetch(
  question: string,
  candidates: readonly ScoredChunk[],
  allow: boolean,
): ScoredChunk | null {
  if (!allow) return null;
  if (question.trim().length < 12) return null;
  const best = candidates[0];
  if (best === undefined) return null;

  const isWeakMatch = best.score < LIVE_FETCH_SCORE_CEILING;
  const isPriceQuestion = PRICE_QUESTION_PATTERN.test(question);
  const asksForPriceWithoutPriceData =
    isPriceQuestion &&
    !candidates.slice(0, 3).some((c) => CURRENCY_PRESENT_PATTERN.test(c.chunk.content));

  if (!isWeakMatch && !asksForPriceWithoutPriceData) return null;

  const isResaleQuestion = RESALE_QUESTION_PATTERN.test(question);
  const eligible = candidates
    .slice(0, 8)
    .filter((c) => permittedTarget(c.chunk.sourceUrl) !== null)
    .filter((c) => {
      if (isResaleQuestion) return true;
      return !RESALE_SOURCE_PATTERN.test(`${c.chunk.sourceUrl} ${c.chunk.sourceTitle}`);
    });

  if (eligible.length === 0) return null;

  if (isPriceQuestion) {
    // Prefer official Tomorrowland product/passes/tickets pages over Zendesk FAQ articles.
    const officialProductPage = eligible.find((c) => !ZENDESK_URL_PATTERN.test(c.chunk.sourceUrl));
    if (officialProductPage !== undefined) return officialProductPage;
  }

  return eligible[0] ?? null;
}

/** Formats a citation line for the refusal copy, so a refusal still links out. */
export function formatSourcesHint(chunks: readonly KnowledgeChunk[]): string {
  return chunks
    .slice(0, 3)
    .map((chunk) => chunk.sourceTitle)
    .join("; ");
}

/** Merges two ranked passage lists, keeping the higher score per chunk id. */
function mergeScoredChunks(
  primary: readonly ScoredChunk[],
  secondary: readonly ScoredChunk[],
  limit: number,
): ScoredChunk[] {
  const byId = new Map<string, ScoredChunk>();
  for (const hit of [...primary, ...secondary]) {
    const existing = byId.get(hit.chunk.id);
    if (existing === undefined || hit.score > existing.score) {
      byId.set(hit.chunk.id, hit);
    }
  }
  return [...byId.values()]
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.chunk.id.localeCompare(right.chunk.id);
    })
    .slice(0, limit);
}

/**
 * Uses the LLM to rewrite a conversational or poorly matched question into
 * TMLGuide search keywords. Budgeted through the spend ledger; fails open to
 * `null` so a rewrite error never blocks the deterministic pipeline.
 */
async function rewriteQueryWithLlm(
  question: string,
  edition: Edition,
  history: readonly ConversationTurn[],
  requestId: string,
  signal: AbortSignal | undefined,
  deps: Pick<AskDeps, "provider" | "ledger">,
): Promise<{ readonly query: string | null; readonly costPence: number }> {
  const messages = buildQueryRewriteMessages(question, edition, history);
  const estimatedInput = estimateMessageTokens(messages);
  const reservationPence = deps.provider.estimateCostPence(estimatedInput, QUERY_REWRITE_MAX_TOKENS);

  const reservation = await deps.ledger.reserve(reservationPence);
  if (!reservation.ok) return { query: null, costPence: 0 };

  const completion = await deps.provider.complete(
    {
      messages,
      maxOutputTokens: QUERY_REWRITE_MAX_TOKENS,
      temperature: 0,
      requestId: `${requestId}:rewrite`,
    },
    signal,
  );

  if (!completion.ok) {
    await deps.ledger.reconcile(reservation.reservedPence, 0);
    return { query: null, costPence: 0 };
  }

  await deps.ledger.reconcile(reservation.reservedPence, completion.usage.costPence);

  const cleaned = completion.text
    .split(/\r?\n/)[0]
    ?.replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUESTION_CHARS);

  return {
    query: cleaned && cleaned.length >= 3 ? cleaned : null,
    costPence: completion.usage.costPence,
  };
}

/**
 * The pipeline.
 *
 * Never throws for a runtime condition: every branch returns an {@link AskResult}.
 */
export async function askGuide(options: AskOptions, deps: AskDeps): Promise<AskResult> {
  const providerName = deps.provider.id;
  const modelName = deps.provider.model;
  const question = sanitiseQuestion(options.question);
  const history = sanitiseHistory(options.history);
  const edition: Edition = inferEditionFromContext(question, options.edition, history);
  /*
    The question handed to a retriever: the reader's own when it stands alone, and
    a follow-up joined to what it refers back to. Built once, because the vector
    store, the lexical retriever and the live-fetch candidate list must all rank
    the same text or a live read could be judged against a different question.
  */
  let retrievalQuery = buildRetrievalQuery(question, history);
  let rewriteCostPence = 0;

  const refuse = (reason: Refusal["reason"], message: string, costPence = rewriteCostPence): AskResult => ({
    answer: "",
    citations: [],
    lastVerified: null,
    refusal: { reason, message },
    model: modelName,
    provider: providerName,
    costPence,
  });

  // 1. Deterministic pre-check.
  const check = preCheck(question);
  if (check.refuse) {
    return refuse(mapPreCheckReason(check.reason), check.message ?? REFUSAL_COPY.noSources, 0);
  }

  // 2. Retrieve. pgvector is an improvement on the ranking, never a replacement
  // for it: a store that answers with nothing usable falls back to the lexical
  // retriever, which is deterministic and always available.
  const retrieveImpl = deps.retrieveImpl ?? retrieve;
  let scored: readonly ScoredChunk[] = [];

  if (deps.vectors !== undefined && deps.vectors !== null) {
    const vectorHits = await deps.vectors.retrieve(retrievalQuery, { edition, limit: ANSWER_TOP_K });
    if (vectorHits !== null && vectorHits.length > 0) scored = vectorHits;
  }

  if (scored.length === 0) {
    scored = retrieveImpl(retrievalQuery, { edition, limit: ANSWER_TOP_K });
  }

  // 2b. LLM query understanding: when keyword retrieval missed or scored weakly
  // on an in-scope question, let the LLM translate conversational phrasing and
  // thread context into TMLGuide search terms and re-retrieve.
  const allowQueryRewrite = deps.allowQueryRewrite ?? process.env.AI_QUERY_REWRITE !== "off";
  const topScore = scored[0]?.score ?? 0;
  if (allowQueryRewrite && !isOutOfScope(question) && (scored.length === 0 || topScore < LIVE_FETCH_SCORE_CEILING)) {
    const rewritten = await rewriteQueryWithLlm(
      question,
      edition,
      history,
      options.requestId,
      options.signal,
      deps,
    );
    rewriteCostPence += rewritten.costPence;
    if (rewritten.query !== null && rewritten.query.toLowerCase() !== retrievalQuery.toLowerCase()) {
      retrievalQuery = rewritten.query;
      const rewrittenHits = retrieveImpl(retrievalQuery, {
        edition,
        limit: ANSWER_TOP_K,
        minCoverage: 0.1,
      });
      if (rewrittenHits.length > 0) {
        scored = mergeScoredChunks(scored, rewrittenHits, ANSWER_TOP_K);
      }
    }
  }

  /*
    The list that decides whether a live read is worth it is the *unfiltered* one, so a
    weak match is visible. A question the verified data answers only loosely is the case
    `docs/ai/terms` §6 says a fetch exists for, and a pipeline that fetched only when
    retrieval returned nothing would miss it entirely.
  */
  const candidates = retrieveImpl(retrievalQuery, { edition, limit: ANSWER_TOP_K, minScore: 0 });

  const passages: SuppliedPassage[] = [];
  let livePassage: SuppliedPassage | null = null;

  // 3. Live transient read, allow-listed and bounded, only for a gap or a weak match.
  const allowLive = deps.allowLiveFetch ?? process.env.AI_LIVE_FETCH !== "off";
  const liveTarget = shouldAttemptLiveFetch(question, candidates, allowLive);

  if (liveTarget !== null) {
    const fetchExcerptImpl = deps.fetchImpl ?? fetchExcerpt;
    const outcome = await fetchExcerptImpl(liveTarget.chunk.sourceUrl);
    if (outcome.ok) {
      livePassage = {
        index: 1,
        id: `live:${liveTarget.chunk.id}`,
        title: outcome.excerpt.sourceTitle,
        text: outcome.excerpt.text,
        sourceUrl: outcome.excerpt.url,
        sourceTitle: outcome.excerpt.sourceTitle,
        // The retrieval timestamp is the honest verification date for a live read: the
        // edge cache can serve a page up to 24 hours stale, so this date says when it
        // was read, not when the page was last edited.
        lastVerified: outcome.excerpt.retrievedAt.slice(0, 10),
        live: true,
      };
    }
  }

  if (scored.length === 0 && livePassage === null) {
    return refuse("no-sources", REFUSAL_COPY.noSources);
  }

  if (livePassage !== null) {
    passages.push(livePassage);
  }
  for (const hit of scored) {
    passages.push(toPassage(hit.chunk, passages.length + 1, false));
  }

  const budget = Math.min(MAX_CONTEXT_TOKENS, Math.max(1200, deps.provider.maxInputTokens - DEFAULT_MAX_OUTPUT_TOKENS));
  const trimmed = trimPassages(passages, budget);

  // 4. Reserve before the call. A refusal here costs nothing.
  const messages = buildMessages(question, trimmed, edition, history);
  const estimatedInput = estimateMessageTokens(messages);
  const reservationPence = deps.provider.estimateCostPence(estimatedInput, DEFAULT_MAX_OUTPUT_TOKENS);

  const reservation = await deps.ledger.reserve(reservationPence);
  if (!reservation.ok) {
    if (reservation.code === "spend-cap") {
      return refuse("spend-cap", REFUSAL_COPY.spendCap);
    }
    console.warn(`[ask] Spend ledger unavailable: ${reservation.detail}`, { requestId: options.requestId });
    // A ledger that cannot be reached must not silently become unlimited spend.
    return refuse("provider-unavailable", REFUSAL_COPY.providerUnavailable);
  }

  // 5. The call.
  const completion = await deps.provider.complete(
    {
      messages,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      requestId: options.requestId,
    },
    options.signal,
  );

  if (!completion.ok) {
    // Hand the reservation back: nothing was generated, so nothing is owed.
    await deps.ledger.reconcile(reservation.reservedPence, 0);

    if (completion.code === "unconfigured") {
      return refuse("unconfigured", REFUSAL_COPY.unconfigured);
    }
    console.warn(`[ask] Provider failed (${completion.code}): ${completion.detail}`, {
      requestId: options.requestId,
      provider: completion.provider,
      model: completion.model,
    });
    if (completion.code === "content-filtered") {
      return refuse("provider-unavailable", REFUSAL_COPY.providerUnavailable);
    }
    return refuse("provider-unavailable", REFUSAL_COPY.providerUnavailable);
  }

  await deps.ledger.reconcile(reservation.reservedPence, completion.usage.costPence);

  // 6. Validate before display.
  const validation = validateAnswer({ answer: completion.text, passages: trimmed, edition });
  if (!validation.ok) {
    console.warn(`[ask] Answer failed validation (${validation.reason}): ${validation.detail}`, {
      requestId: options.requestId,
    });
    return {
      ...refuse(
        validation.reason === "invented-price" || validation.reason === "wrong-currency"
          ? "not-published"
          : "provider-unavailable",
        validation.reason === "invented-price" || validation.reason === "wrong-currency"
          ? REFUSAL_COPY.notPublished
          : REFUSAL_COPY.providerUnavailable,
      ),
      costPence: rewriteCostPence + completion.usage.costPence,
    };
  }

  // 7. Citations are ours, built from the passages we sent.
  const used = citedIndices(completion.text, trimmed.length);
  const chosen = used.length > 0 ? trimmed.filter((passage) => used.includes(passage.index)) : trimmed.slice(0, 3);

  const citations: Citation[] = chosen.map((passage) => ({
    index: passage.index,
    sourceUrl: passage.sourceUrl,
    sourceTitle: passage.sourceTitle,
    lastVerified: passage.lastVerified,
    live: passage.live,
  }));

  const answerText = stripInvalidCitations(completion.text, trimmed.length);

  return {
    answer: answerText,
    citations,
    lastVerified: oldestDate(citations.map((citation) => citation.lastVerified)),
    refusal: null,
    model: completion.model,
    provider: completion.provider,
    costPence: rewriteCostPence + completion.usage.costPence,
  };
}

/**
 * Maps a pre-check reason onto the refusal vocabulary the route returns.
 *
 * A prompt injection is reported as `prompt-injection` rather than `out-of-scope`
 * because the distinction is useful in an operator log: a run of injection
 * attempts is an incident, while a run of out-of-scope questions is a gap in the
 * guide. The reader sees the same panel either way.
 */
function mapPreCheckReason(reason: PreCheckReason | undefined): RefusalReason {
  switch (reason) {
    case "prompt-injection":
      return "prompt-injection";
    default:
      return "out-of-scope";
  }
}

/**
 * The retrieval-only path used by `scripts/eval-ai.mjs --retrieval-only`.
 *
 * Returns the passages a question would ground an answer in, without a provider
 * call, so coverage can be measured offline at zero cost.
 */
export function retrievalCoverage(
  question: string,
  edition: Edition = "all",
  limit: number = DEFAULT_TOP_K,
): readonly ScoredChunk[] {
  return retrieve(question, { edition, limit }, getKnowledgeBase());
}

/** Re-exported so the route can show the edition date range in its copy. */
export { formatDateRange };
