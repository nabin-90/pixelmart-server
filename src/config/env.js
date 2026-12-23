import path from "node:path";
import { fileURLToPath } from "node:url";

import dotenv from "dotenv";

// Load .env from the project root (one level above src/), independent
// of the current working directory the server was started from.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
dotenv.config({ path: path.join(projectRoot, ".env"), quiet: true });

const REQUIRED_VARIABLES = [
  "BETTER_AUTH_URL",
  "CLIENT_URLS",
  "MONGODB_URI",
  "MONGODB_DB_NAME",
];

const missing = REQUIRED_VARIABLES.filter(
  (name) => !process.env[name]?.trim()
);
if (missing.length > 0) {
  // Names only — never print environment values.
  throw new Error(
    `Missing required environment variable(s): ${missing.join(", ")}`
  );
}

function parsePort(rawValue) {
  if (!rawValue?.trim()) return 8000;
  const port = Number(rawValue.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid PORT environment variable");
  }
  return port;
}

function parseNodeEnv(rawValue) {
  const nodeEnv = rawValue?.trim() || "development";
  if (!["development", "production", "test"].includes(nodeEnv)) {
    throw new Error("Invalid NODE_ENV environment variable");
  }
  return nodeEnv;
}

function parseClientUrls(rawValue) {
  const origins = rawValue
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      let url;
      try {
        url = new URL(entry);
      } catch {
        throw new Error("Invalid CLIENT_URLS origin entry");
      }
      const isValidOrigin =
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        (url.pathname === "/" || url.pathname === "");
      if (!isValidOrigin) {
        throw new Error("Invalid CLIENT_URLS origin entry");
      }
      return url.origin;
    });

  if (origins.length === 0) {
    throw new Error("Missing required environment variable(s): CLIENT_URLS");
  }
  return [...new Set(origins)];
}

function parseBetterAuthUrl(rawValue) {
  let url;
  try {
    url = new URL(rawValue.trim());
  } catch {
    throw new Error("Invalid BETTER_AUTH_URL environment variable");
  }
  const isValid =
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash;
  if (!isValid) {
    throw new Error("Invalid BETTER_AUTH_URL environment variable");
  }
  // Normalize: origin plus path without a trailing slash. This value
  // is the JWT issuer/audience and the base for the JWKS URL.
  return url.origin + url.pathname.replace(/\/+$/, "");
}

const mongodbDbName = process.env.MONGODB_DB_NAME.trim();
if (mongodbDbName !== "pixelmart") {
  throw new Error("Invalid MONGODB_DB_NAME environment variable");
}

const nodeEnv = parseNodeEnv(process.env.NODE_ENV);

// Optional Stripe test-mode configuration. Absent values disable
// payment endpoints with 503s instead of failing server boot, so
// the rest of the API (and the test suite) works unconfigured.
// Values are read here only — never logged or exposed to clients.
function optionalEnvValue(name) {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

const stripeSecretKey = optionalEnvValue("STRIPE_SECRET_KEY");
const stripeWebhookSecret = optionalEnvValue("STRIPE_WEBHOOK_SECRET");

// Optional Gemini configuration for AI product recommendations.
// Absent key disables the recommendations endpoint with 503
// instead of failing server boot. The model name is configurable
// and defaults to gemini-helium. Values are never logged/exposed.
const geminiApiKey = optionalEnvValue("GEMINI_API_KEY");
const geminiModel = optionalEnvValue("GEMINI_MODEL") || "gemini-helium";

export const env = Object.freeze({
  betterAuthUrl: parseBetterAuthUrl(process.env.BETTER_AUTH_URL),
  port: parsePort(process.env.PORT),
  nodeEnv,
  isProduction: nodeEnv === "production",
  clientUrls: Object.freeze(parseClientUrls(process.env.CLIENT_URLS)),
  mongodbUri: process.env.MONGODB_URI.trim(),
  mongodbDbName,
  stripeSecretKey,
  stripeWebhookSecret,
  geminiApiKey,
  geminiModel,
});
