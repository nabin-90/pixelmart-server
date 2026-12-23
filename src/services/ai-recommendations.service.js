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

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("gemini timeout"));
    }, timeoutMs);
  });
  let response;
  try {
    response = await Promise.race([
      client.models.generateContent({
        model: getGeminiModel(),
        contents: [
          `User request: ${message}`,
          "",
          "PixelMart catalog (JSON):",
          JSON.stringify(catalog),
        ].join("\n"),
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: "application/json",
          temperature: 0.4,
          abortSignal: controller.signal,
        },
      }),
      timeout,
    ]);
  } catch {
    // Timeout or provider failure: never surface provider details.
    throw httpError(
      502,
      "The AI recommendation service is unavailable right now. Please try again later or browse products."
    );
  } finally {
    clearTimeout(timer);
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
