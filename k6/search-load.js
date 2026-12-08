/**
 * k6 Load Test — Semantic Search under 100 concurrent users
 * ──────────────────────────────────────────────────────────
 * Simulates realistic search traffic to measure:
 *   - p95 / p99 latency under load
 *   - Cache hit rate (Layer 2 and Layer 3) across concurrent users
 *   - Error rate
 *   - How the server holds up at 100 VUs
 *
 * Traffic shape:
 *   - 70% warm queries  (repeat — should hit Layer 3 result cache)
 *   - 20% similar queries (semantic — should hit Layer 2)
 *   - 10% cold queries  (unique — full Gemini + DB pipeline)
 *
 * Run (requires k6 installed — https://k6.io/docs/get-started/installation/):
 *   k6 run k6/search-load.js
 *
 * Against a different host:
 *   k6 run -e BASE_URL=https://your-app.vercel.app k6/search-load.js
 *
 * Stages:
 *   0 → 100 users over 30s  (ramp up)
 *   100 users for 1 min     (sustained load)
 *   100 → 0 users over 15s  (ramp down)
 */

import http   from "k6/http";
import { check, sleep } from "k6";
import { Rate, Trend, Counter } from "k6/metrics";

// ─── Custom metrics ───────────────────────────────────────────────────────────
const errorRate       = new Rate("error_rate");
const coldLatency     = new Trend("cold_search_ms",    true); // full pipeline
const warmLatency     = new Trend("warm_search_ms",    true); // Layer 3 hit
const semanticLatency = new Trend("semantic_search_ms",true); // Layer 2 hit
const cacheHits       = new Counter("cache_hits");
const cacheMisses     = new Counter("cache_misses");

// ─── Load test config ─────────────────────────────────────────────────────────
export const options = {
  stages: [
    { duration: "30s", target: 100 }, // ramp up to 100 users
    { duration: "60s", target: 100 }, // hold at 100 users
    { duration: "15s", target: 0   }, // ramp down
  ],
  thresholds: {
    // Warm queries (cache hits) must stay fast under load
    warm_search_ms:     ["p(95)<200"],   // 95% of cache hits under 200ms
    // Cold queries (Gemini + DB) are slower — allow up to 3s
    cold_search_ms:     ["p(95)<3000"],  // 95% of cold searches under 3s
    // Overall error rate
    error_rate:         ["rate<0.05"],   // less than 5% errors
    http_req_duration:  ["p(99)<4000"],  // 99% of all requests under 4s
  },
};

const BASE_URL = __ENV.BASE_URL || "http://localhost:3001";

// ─── Query pools ──────────────────────────────────────────────────────────────
// Warm: repeated across VUs — these will populate and hit Layer 3 cache
const WARM_QUERIES = [
  "javascript performance optimization",
  "react hooks tutorial",
  "database indexing strategies",
  "authentication best practices",
  "machine learning basics",
  "css flexbox layout",
  "node.js async await",
  "typescript interfaces",
  "git branching strategy",
  "docker containerization",
];

// Similar: semantically close to warm queries — target Layer 2 semantic cache
const SIMILAR_QUERIES = [
  "js performance tips",
  "react hooks guide",
  "database index performance",
  "auth security best practices",
  "ml fundamentals",
  "css grid vs flexbox",
  "nodejs promises vs async",
  "typescript generics",
  "git rebase workflow",
  "docker compose setup",
];

// Cold: unique per VU iteration — always misses all caches
const COLD_QUERY_PREFIXES = [
  "how to implement",
  "best way to handle",
  "example of using",
  "tutorial for building",
  "guide to setting up",
];
const COLD_QUERY_SUFFIXES = [
  "websockets",
  "oauth2",
  "redis caching",
  "graphql subscriptions",
  "message queues",
  "rate limiting",
  "database migrations",
  "cdn configuration",
  "microservices patterns",
  "serverless functions",
];

function coldQuery() {
  const prefix = COLD_QUERY_PREFIXES[Math.floor(Math.random() * COLD_QUERY_PREFIXES.length)];
  const suffix = COLD_QUERY_SUFFIXES[Math.floor(Math.random() * COLD_QUERY_SUFFIXES.length)];
  // Add VU id + timestamp to make it unique and guarantee a cache miss
  return `${prefix} ${suffix} vu${__VU}-${Date.now()}`;
}

// ─── Auth — each VU logs in once at setup ────────────────────────────────────
export function setup() {
  const res = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({
      email:    __ENV.BENCH_EMAIL    || "uttkarshsingh450@gmail.com",
      password: __ENV.BENCH_PASSWORD || "Uttkarsh@123",
    }),
    { headers: { "Content-Type": "application/json" } }
  );

  if (res.status !== 200) {
    throw new Error(`Login failed: ${res.body}`);
  }

  return { accessToken: res.json("accessToken") };
}

// ─── Default function — runs once per VU per iteration ───────────────────────
export default function ({ accessToken }) {
  const headers = {
    "Content-Type":  "application/json",
    "Authorization": `Bearer ${accessToken}`,
  };

  // Pick query type based on weighted distribution:
  //   70% warm, 20% similar, 10% cold
  const roll = Math.random();
  let query, expectedLayer;

  if (roll < 0.70) {
    query         = WARM_QUERIES[Math.floor(Math.random() * WARM_QUERIES.length)];
    expectedLayer = "warm";
  } else if (roll < 0.90) {
    query         = SIMILAR_QUERIES[Math.floor(Math.random() * SIMILAR_QUERIES.length)];
    expectedLayer = "similar";
  } else {
    query         = coldQuery();
    expectedLayer = "cold";
  }

  const start = Date.now();
  const res   = http.post(
    `${BASE_URL}/api/clips/search`,
    JSON.stringify({ query, topK: 10 }),
    { headers, tags: { query_type: expectedLayer } }
  );
  const durationMs = Date.now() - start;

  // ── Checks ──────────────────────────────────────────────────────────────────
  const ok = check(res, {
    "status 200":      (r) => r.status === 200,
    "has results key": (r) => r.json("results") !== undefined,
    "has meta key":    (r) => r.json("meta")    !== undefined,
  });

  errorRate.add(!ok);

  if (!ok) {
    sleep(1);
    return;
  }

  // ── Record latency by cache layer ───────────────────────────────────────────
  const meta       = res.json("meta");
  const cacheLayer = meta?.cacheLayer ?? 0;
  const cacheHit   = meta?.cacheHit   ?? false;

  if (cacheHit && cacheLayer === 3) {
    warmLatency.add(durationMs);
    cacheHits.add(1);
  } else if (cacheHit && cacheLayer === 2) {
    semanticLatency.add(durationMs);
    cacheHits.add(1);
  } else {
    coldLatency.add(durationMs);
    cacheMisses.add(1);
  }

  // Realistic user think time between searches: 1–3 seconds
  sleep(1 + Math.random() * 2);
}
