import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync("src/lib/oauth/config.ts", "utf8");
const callback = readFileSync("src/app/api/auth/oauth/google/callback/route.ts", "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function loadWithEnv(env) {
  const exports = {};
  vm.runInNewContext(js, { exports, process: { env }, URL }, { filename: "google-oauth-config.js" });
  return exports;
}

const req = { nextUrl: { origin: "https://manna-backend-nine.vercel.app" } };
test("Google customer OAuth uses the frontend for authorization callback", () => {
  const env = {
    MANNA_APP_ENV: "staging", APP_ENV: "staging",
    MANNA_CUSTOMER_FRONTEND_URL: "https://manna-frontend.vercel.app/",
    NEXT_PUBLIC_APP_URL: "https://manna-backend-nine.vercel.app",
    GOOGLE_OAUTH_CLIENT_ID: "mock-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "mock-secret",
  };
  const mod = loadWithEnv(env);
  assert.equal(mod.getGoogleOAuthConfig(req).redirectUri,
    "https://manna-frontend.vercel.app/api/auth/oauth/google/callback");
  assert.equal(mod.getAppBaseUrl(req), "https://manna-backend-nine.vercel.app");
  assert.match(callback, /getGoogleCustomerBaseUrl,/);
  assert.match(callback, /\$\{getGoogleCustomerBaseUrl\(req\)\}\//);
});

test("Google customer OAuth rejects unsafe origins and missing staging configuration", () => {
  const env = {
    MANNA_APP_ENV: "staging", APP_ENV: "staging",
    MANNA_CUSTOMER_FRONTEND_URL: "https://manna-frontend.vercel.app",
  };
  const mod = loadWithEnv(env);
  for (const invalid of [
    "http://manna-frontend.vercel.app",
    "https://manna-frontend.vercel.app/other",
    "https://manna-frontend.vercel.app/?query=1",
    "https://alice:bob@manna-frontend.vercel.app",
    "not-a-url",
  ]) {
    env.MANNA_CUSTOMER_FRONTEND_URL = invalid;
    assert.throws(() => mod.getGoogleCustomerBaseUrl(req), /MANNA_CUSTOMER_FRONTEND_URL/);
  }
  delete env.MANNA_CUSTOMER_FRONTEND_URL;
  assert.throws(() => mod.getGoogleCustomerBaseUrl(req), /MANNA_CUSTOMER_FRONTEND_URL/);
});

test("Google OAuth legacy behavior outside staging remains compatible", () => {
  const env = {
    MANNA_APP_ENV: "production", APP_ENV: "production",
    NEXT_PUBLIC_APP_URL: "https://manna-backend-nine.vercel.app",
    GOOGLE_OAUTH_CLIENT_ID: "mock-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "mock-secret",
  };
  const mod = loadWithEnv(env);
  assert.equal(mod.getGoogleOAuthConfig(req).redirectUri,
    "https://manna-backend-nine.vercel.app/api/auth/oauth/google/callback");
  assert.match(source, /export function getAppleOAuthConfig\(req: NextRequest\): AppleOAuthConfig \{\s*const baseUrl = getAppBaseUrl\(req\);/);
});