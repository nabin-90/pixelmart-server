import { GoogleGenAI } from "@google/genai";

import { env } from "../config/env.js";

// Lazy, test-injectable Gemini client factory (mirrors the Stripe
// client pattern). The real client is constructed on first use
// from the server-only GEMINI_API_KEY; when absent,
// getGeminiClient() returns null and the recommendations endpoint
// responds 503 instead of failing server boot. The API key is
// never logged or exposed. Tests inject a fake client via
// setGeminiClientForTesting so no network or real keys are used.

let realClient = null;
let injectedClient = undefined; // undefined = not injected

export function setGeminiClientForTesting(clientOrUndefined) {
  injectedClient = clientOrUndefined;
  if (clientOrUndefined === undefined) {
    realClient = null;
  }
}

export function isGeminiConfigured() {
  return getGeminiClient() !== null;
}

export function getGeminiClient() {
  if (injectedClient !== undefined) {
    return injectedClient;
  }
  if (realClient) return realClient;

  const apiKey = env.geminiApiKey;
  if (!apiKey) return null;

  realClient = new GoogleGenAI({ apiKey });
  return realClient;
}

export function getGeminiModel() {
  return env.geminiModel;
}
