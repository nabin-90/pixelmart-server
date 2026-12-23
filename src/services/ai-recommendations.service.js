import { getGeminiClient, getGeminiModel } from "./gemini.service.js";
import {
  listPublicProducts,
  serializePublicProduct,
} from "./product.service.js";

// AI product recommendations (public, discovery-oriented). The
// model only ever sees a bounded snapshot of currently public
// products (approved, active seller — the same visibility rules
// as the public catalog) and returns structured JSON with a reply
// plus product ids. Every returned id is re-validated against
// that exact candidate set and resolved through the existing
// public serializer, so model output can never invent products,
// prices, ratings, or urls. When Gemini is not configured the
// endpoint responds 503; provider failures/timeouts respond 502;
// unparseable output falls back to an honest empty result.

export const RECOMMENDATION_LIMIT = 4;
export const CATALOG_LIMIT = 20;
const MESSAGE_MAX_LENGTH = 500;
const DEFAULT_TIMEOUT_MS = 20000;
// Transient provider failures only (quota/hiccup windows observed
// in diagnostics): 429 RESOURCE_EXHAUSTED and 503 UNAVAILABLE.
// Permanent errors (invalid key, malformed request, other 4xx)
// are never retried.
const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUSES = new Set([429, 503]);
const BACKOFF_BASE_MS = 500;

const SYSTEM_INSTRUCTION = [
  "You are PixelMart's product recommendation assistant for a digital products marketplace.",
  "Recommend only products from the supplied catalog that genuinely suit the user's request.",
  'Reply with ONLY strict JSON of the form {"reply": string, "recommendedIds": string[]}.',
  "recommendedIds must contain at most 4 ids copied exactly from the catalog, most suitable first.",
  "Never invent product ids, names, prices, ratings, or URLs. Do not recommend products outside the catalog.",
  "In reply, briefly explain why each recommended product matches the request.",
  "If no catalog product suitably matches, return an empty recommendedIds array and clearly say that PixelMart does not currently have a suitable product, suggesting they browse all products.",
].join(" ");

const EMPTY_CATALOG_REPLY =
  "PixelMart doesn't have any public products available right now, so there is nothing to recommend yet. Please check back soon or browse the marketplace later.";
const NO_MATCH_REPLY =
  "I couldn't find a suitable product for your request in the marketplace right now. You can browse all products to explore what's available.";
const FALLBACK_REPLY =
  "I couldn't generate recommendations right now. Please browse all products to explore what's available.";

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function validateMessage(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  const extra = Object.keys(body).filter((key) => key !== "message");
  if (extra.length > 0) {
    throw httpError(400, "Only message may be provided");
  }
  const { message } = body;
  if (typeof message !== "string" || !message.trim()) {
    throw httpError(400, "message is required");
  }
  const trimmed = message.trim();
  if (trimmed.length > MESSAGE_MAX_LENGTH) {
    throw httpError(400, `message must be at most ${MESSAGE_MAX_LENGTH} characters`);
  }
  return trimmed;
}

function catalogContextEntry(doc) {
  return {
    id: String(doc._id),
    name: doc.name,
    description: String(doc.description || "").slice(0, 400),
    shortDescription: String(doc.shortDescription || "").slice(0, 200),
    category: doc.categoryName ?? null,
    tags: Array.isArray(doc.tags) ? doc.tags.slice(0, 10) : [],
    software: doc.software ?? "",
    fileType: doc.fileType ?? null,
    finalPrice: doc.finalPrice,
    discountPrice: doc.discountPrice ?? null,
    averageRating: doc.averageRating ?? 0,
    reviewCount: doc.reviewCount ?? 0,
    sellerName: doc.sellerName ?? null,
  };
}

function parseModelOutput(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const candidates = [text.trim()];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try the next candidate shape.
    }
  }
  return null;
}

// Numeric provider status from an SDK ApiError (status or code).
function providerStatus(err) {
  const status = err?.status ?? err?.code;
  return Number.isInteger(status) ? status : null;
}

// Retry-After hint in ms, from response headers when present,
// else a google.rpc.RetryInfo retryDelay embedded in the error
// body. Returns null when the provider gave no hint.
function retryAfterMs(err) {
  try {
    const headers = err?.headers;
    let raw;
    if (headers) {
      raw =
        typeof headers.get === "function"
          ? headers.get("retry-after")
          : (headers["retry-after"] ?? headers["Retry-After"]);
    }
    if (raw !== undefined && raw !== null && raw !== "") {
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
      const at = Date.parse(String(raw));
      if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
    }
  } catch {
    // Fall through to body-based hints.
  }
  try {
    const parsed = JSON.parse(err?.message || "");
    for (const detail of parsed?.error?.details || []) {
      const match = String(detail?.retryDelay || "").match(/^([\d.]+)s$/);
      if (match) return Number(match[1]) * 1000;
    }
  } catch {
    // No usable hint.
  }
  return null;
}

function backoffMs(attempt) {
  // Exponential backoff (500ms, 1000ms, …) plus up to 250ms jitter.
  return BACKOFF_BASE_MS * 2 ** (attempt - 1) + Math.random() * 250;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function providerUnavailableError() {
  return httpError(
    502,
    "The AI recommendation service is unavailable right now. Please try again later or browse products."
  );
}

export async function getAiRecommendations(body, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const message = validateMessage(body);

  const client = getGeminiClient();
  if (!client) {
    throw httpError(
      503,
      "AI recommendations are not configured right now. Please browse products instead."
    );
  }

  // Real, currently public catalog (approved + active seller),
  // bounded to the most recent 20 for the prompt.
  const { items: catalogDocs } = await listPublicProducts(
    {},
    { page: 1, pageSize: CATALOG_LIMIT }
  );
  if (!catalogDocs || catalogDocs.length === 0) {
    return { reply: EMPTY_CATALOG_REPLY, recommendations: [] };
  }

  const candidates = new Map(
    catalogDocs.map((doc) => [String(doc._id), doc])
  );
  const catalog = catalogDocs.map(catalogContextEntry);

  // One overall deadline bounds every attempt and every backoff
  // sleep. Each attempt gets its own AbortController, aborted when
  // the deadline fires; the race also guards clients that ignore
  // abort signals. Only transient 429/503 failures retry.
  const deadline = Date.now() + timeoutMs;
  const contents = [
    `User request: ${message}`,
    "",
    "PixelMart catalog (JSON):",
    JSON.stringify(catalog),
  ].join("\n");

  let response;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw providerUnavailableError();
    }
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("gemini timeout"));
      }, remaining);
    });
    try {
      response = await Promise.race([
        client.models.generateContent({
          model: getGeminiModel(),
          contents,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            responseMimeType: "application/json",
            temperature: 0.4,
            abortSignal: controller.signal,
          },
        }),
        timeout,
      ]);
      break;
    } catch (err) {
      const status = providerStatus(err);
      if (!RETRYABLE_STATUSES.has(status) || attempt === MAX_ATTEMPTS) {
        // Permanent error, deadline race, or retries exhausted:
        // preserve the existing safe 502 (no provider details).
        throw providerUnavailableError();
      }
      const waitMs = retryAfterMs(err) ?? backoffMs(attempt);
      if (Date.now() + waitMs >= deadline) {
        throw providerUnavailableError();
      }
      await sleep(waitMs);
    } finally {
      clearTimeout(timer);
    }
  }

  const parsed = parseModelOutput(response?.text);
  if (!parsed) {
    return { reply: FALLBACK_REPLY, recommendations: [] };
  }

  const rawIds = Array.isArray(parsed.recommendedIds)
    ? parsed.recommendedIds
    : [];
  const seen = new Set();
  const recommendations = [];
  for (const rawId of rawIds) {
    if (recommendations.length >= RECOMMENDATION_LIMIT) break;
    const id = String(rawId);
    if (!candidates.has(id) || seen.has(id)) continue;
    seen.add(id);
    recommendations.push(serializePublicProduct(candidates.get(id)));
  }

  if (recommendations.length === 0) {
    return { reply: NO_MATCH_REPLY, recommendations: [] };
  }

  const reply =
    typeof parsed.reply === "string" && parsed.reply.trim()
      ? parsed.reply.trim()
      : "I found some products that may fit your needs.";
  return { reply, recommendations };
}
