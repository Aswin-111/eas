// Failed-login limiter: hashed keys (never the raw user_name), a hard cap on
// live keys, and the same user_name normalisation as the login controller.
import { describe, it, expect } from "vitest";
import { createLoginLimiter, limiterKey } from "../../middleware/loginLimiter.js";

function fakeRes() {
  return {
    statusCode: 200,
    set() {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    json() {
      this.end();
      return this;
    },
    end() {},
  };
}

/** One failed (401) login through the middleware. */
function failOnce(limiter, req) {
  const res = fakeRes();
  let passed = false;
  limiter(req, res, () => {
    passed = true;
  });
  if (passed) {
    res.statusCode = 401;
    res.end();
  }
  return res.statusCode;
}

describe("limiterKey", () => {
  it("never holds the raw user_name: ip + '|' + 32 hex chars, even for a 1 MB name", () => {
    const huge = "A".repeat(1024 * 1024);
    const key = limiterKey({ ip: "10.0.0.1", body: { user_name: huge } });
    expect(key).toMatch(/^10\.0\.0\.1\|[0-9a-f]{32}$/);
    expect(key).not.toContain("AAAA");
  });

  it("is case/space-insensitive on the name", () => {
    const a = limiterKey({ ip: "1.1.1.1", body: { user_name: " Rep1 " } });
    const b = limiterKey({ ip: "1.1.1.1", body: { user_name: "rep1" } });
    expect(a).toBe(b);
  });

  it("normalises like the controller: number 1234 and string '1234' share a key", () => {
    const n = limiterKey({ ip: "1.1.1.1", body: { user_name: 1234 } });
    const s = limiterKey({ ip: "1.1.1.1", body: { user_name: "1234" } });
    const empty = limiterKey({ ip: "1.1.1.1", body: {} });
    expect(n).toBe(s);
    expect(n).not.toBe(empty);
  });

  it("objects (rejected by the controller with 400) do not become a key of their own", () => {
    const obj = limiterKey({ ip: "1.1.1.1", body: { user_name: { $ne: null } } });
    expect(obj).toBe(limiterKey({ ip: "1.1.1.1", body: {} }));
  });
});

describe("limiter store is bounded", () => {
  it("1000 distinct failed logins with 10 KB names keep at most maxKeys short keys, oldest evicted", () => {
    const store = new Map();
    let t = 1_000_000;
    const limiter = createLoginLimiter({ store, maxKeys: 100, now: () => t });
    const pad = "x".repeat(10 * 1024);
    for (let i = 0; i < 1000; i++) {
      t += 1;
      failOnce(limiter, { ip: "9.9.9.9", body: { user_name: `u${i}${pad}` } });
      expect(store.size).toBeLessThanOrEqual(100);
    }
    expect(store.size).toBe(100);
    for (const k of store.keys()) expect(k.length).toBeLessThanOrEqual("9.9.9.9|".length + 32);
    const keyOf = (i) => limiterKey({ ip: "9.9.9.9", body: { user_name: `u${i}${pad}` } });
    expect(store.has(keyOf(999))).toBe(true); // newest kept
    expect(store.has(keyOf(0))).toBe(false); // oldest evicted
    expect(store.has(keyOf(899))).toBe(false);
    expect(store.has(keyOf(900))).toBe(true);
  });

  it("expired entries are dropped before live ones when full", () => {
    const store = new Map();
    let t = 0;
    const limiter = createLoginLimiter({ store, maxKeys: 3, now: () => t });
    failOnce(limiter, { ip: "1.1.1.1", body: { user_name: "old" } });
    t += 15 * 60 * 1000 + 1; // "old" has expired
    failOnce(limiter, { ip: "1.1.1.1", body: { user_name: "a" } });
    failOnce(limiter, { ip: "1.1.1.1", body: { user_name: "b" } });
    failOnce(limiter, { ip: "1.1.1.1", body: { user_name: "c" } });
    const k = (n) => limiterKey({ ip: "1.1.1.1", body: { user_name: n } });
    expect([...store.keys()]).toEqual([k("a"), k("b"), k("c")]);
  });
});
