import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import backendConfig from "../api/shiftstack-backend-config.mjs";

const app = readFileSync(new URL("../index.html", import.meta.url), "utf8");

function invokeConfig() {
  const res = {
    code: 0,
    payload: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
  backendConfig({ method: "GET" }, res);
  return res;
}

test("shared marketplace stays unavailable without explicit launch flag", () => {
  const keys = ["SHIFTSTACK_MARKETPLACE_LIVE_ENABLED", "SHIFTSTACK_SUPABASE_URL", "SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY"];
  const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    process.env.SHIFTSTACK_SUPABASE_URL = "https://example.supabase.co";
    process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_example";
    for (const value of ["false", "preview", ""]) {
      process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED = value;
      const result = invokeConfig();
      assert.equal(result.code, 503);
      assert.equal(result.payload.ready, false);
      assert.equal(result.payload.publishableKey, undefined);
    }
    delete process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED;
    assert.equal(invokeConfig().code, 503);
    process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED = "true";
    const live = invokeConfig();
    assert.equal(live.code, 200);
    assert.equal(live.payload.ready, true);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("preview listings and responses cannot be mistaken for live jobs", () => {
  assert.match(app, /MARKETPLACE PREVIEW ONLY:/);
  assert.match(app, /NOT delivered to other users/);
  assert.match(app, /LOCAL PREVIEW/);
  assert.match(app, /Save Preview Response/);
  assert.match(app, /It was NOT sent to anyone/);
  assert.match(app, /NOT visible to employers or contractors/);
});

test("marketplace must retain core job tracker and Play Billing", () => {
  assert.match(app, /function readStoredJobs\(/);
  assert.match(app, /function addJob\(/);
  assert.match(app, /function render\(/);
  assert.match(app, /function localDateKey\(/);
  assert.match(app, /const SHIFTSTACK_PREMIUM_PRODUCT_ID = "shiftstack_premium"/);
  assert.match(app, /GOOGLE_PLAY_BILLING_METHOD = "https:\/\/play\.google\.com\/billing"/);
  assert.match(app, /function toggleWorkMarketplace\(/);
});

test("inline marketplace script parses without running on a customer device", () => {
  const scripts = [...app.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0, "Expected at least one inline script");
  for (const [, source] of scripts) new Function(source);
});

test("date-only reminders avoid UTC calendar drift", () => {
  assert.match(app, /const todayDate = localDateKey\(\)/);
  assert.match(app, /jobs\[i\]\.followUp = localDateKey\(next\)/);
  assert.match(app, /followUp = localDateKey\(d\)/);
});

test("compact mobile design has all four screens without duplicating data fields", () => {
  for (const tab of ["jobs", "work", "resumes", "premium"]) {
    assert.match(app, new RegExp('data-tab="' + tab + '"'));
  }
  for (const id of ["jobsScreen", "workMarketplace", "resumePanel", "premiumScreen", "jobInput", "shiftStackAccountPanel"]) {
    assert.equal(app.split('id="' + id + '"').length - 1, 1, id + " must appear once");
  }
  assert.match(app, /function setAppScreen\(/);
  assert.match(app, /data-active-screen="jobs"/);
  assert.match(app, /class="compact-detail"/);
  assert.match(app, /<nav class="app-nav"/);
});

test("marketplace preview keeps description details expandable and separate from actions", () => {
  assert.match(app, /<details class="market-card-details">/);
  assert.match(app, /<summary>Details &amp; requirements<\/summary>/);
  assert.match(app, /<div class="work-actions">/);
  assert.match(app, /class="work-account-chip"|class="account-trigger"/);
});
