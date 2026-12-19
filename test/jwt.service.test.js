import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { SignJWT, exportJWK, generateKeyPair } from "jose";

// These tests stand up a throwaway JWKS server with a locally
// generated Ed25519 keypair (the same algorithm Better Auth's JWT
// plugin uses by default) and point BETTER_AUTH_URL at it BEFORE the
// service module is imported, so env.js keeps the test value (dotenv
// never overrides variables that are already set).
const USER_ID = "phase4-test-user-id-001";
const KID = "phase4-test-key";

let server;
let baseUrl;
let privateKey;
let otherPrivateKey;
let verifyJwtToken;

before(async () => {
  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: KID, alg: "EdDSA" };

  otherPrivateKey = (await generateKeyPair("EdDSA")).privateKey;

  server = http.createServer((req, res) => {
    if (req.url === "/api/auth/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  process.env.BETTER_AUTH_URL = baseUrl;
  ({ verifyJwtToken } = await import("../src/services/jwt.service.js"));
});

after(() => {
  server?.close();
});

function mint({
  issuer = baseUrl,
  audience = baseUrl,
  subject = USER_ID,
  key = privateKey,
  kid = KID,
  expiresIn = "5m",
} = {}) {
  return new SignJWT({ id: subject, role: "buyer" })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setSubject(subject)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

describe("jwt.service verifyJwtToken", () => {
  it("accepts a valid token and returns verified claims", async () => {
    const token = await mint();
    const payload = await verifyJwtToken(token);
    assert.equal(payload.sub, USER_ID);
    assert.equal(payload.id, USER_ID);
    assert.equal(payload.role, "buyer");
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ id: USER_ID, role: "buyer" })
      .setProtectedHeader({ alg: "EdDSA", kid: KID })
      .setSubject(USER_ID)
      .setIssuer(baseUrl)
      .setAudience(baseUrl)
      .setIssuedAt(now - 7200)
      .setExpirationTime(now - 3600)
      .sign(privateKey);
    await assert.rejects(() => verifyJwtToken(token));
  });

  it("rejects a token with the wrong issuer", async () => {
    const token = await mint({ issuer: "http://127.0.0.1:1" });
    await assert.rejects(() => verifyJwtToken(token));
  });

  it("rejects a token with the wrong audience", async () => {
    const token = await mint({ audience: "http://127.0.0.1:1" });
    await assert.rejects(() => verifyJwtToken(token));
  });

  it("rejects a tampered token", async () => {
    const token = await mint();
    const [header, claims, signature] = token.split(".");
    const tamperedSig = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    await assert.rejects(() => verifyJwtToken(`${header}.${claims}.${tamperedSig}`));
  });

  it("rejects a token signed with an unknown key id", async () => {
    const token = await mint({ key: otherPrivateKey, kid: "unknown-kid" });
    await assert.rejects(() => verifyJwtToken(token));
  });

  it("rejects malformed tokens", async () => {
    await assert.rejects(() => verifyJwtToken("not-a-jwt"));
    await assert.rejects(() => verifyJwtToken("abc.def.ghi"));
    await assert.rejects(() => verifyJwtToken(""));
  });
});
