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

export const env = Object.freeze({
  betterAuthUrl: parseBetterAuthUrl(process.env.BETTER_AUTH_URL),
  port: parsePort(process.env.PORT),
  nodeEnv,
  isProduction: nodeEnv === "production",
  clientUrls: Object.freeze(parseClientUrls(process.env.CLIENT_URLS)),
  mongodbUri: process.env.MONGODB_URI.trim(),
  mongodbDbName,
});
