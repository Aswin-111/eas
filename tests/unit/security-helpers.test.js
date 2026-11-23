import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { escapeHtml, escapeRegex, formatZodError, searchParam } from "../../controllers/cust.controller.js";
import { collectRequestedComps, getGuardMode } from "../../middleware/billingGuard.js";
import { createLoginLimiter } from "../../middleware/loginLimiter.js";

describe("escapeHtml", () => {
  it("escapes & < > \" and '", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;"
    );
  });
  it("handles null/undefined/numbers", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(12.5)).toBe("12.5");
  });
});

describe("escapeRegex / searchParam", () => {
  it("escapes every regex metacharacter", () => {
    const s = ".*+?^${}()|[]\\";
    expect(new RegExp(`^${escapeRegex(s)}$`).test(s)).toBe(true);
  });
  it("searchParam keeps strings only, trimmed, capped at 100", () => {
    expect(searchParam("  ab ")).toBe("ab");
    expect(searchParam({ $ne: "" })).toBe("");
    expect(searchParam(["first", "second"])).toBe("first");
    expect(searchParam(undefined)).toBe("");
    expect(searchParam("x".repeat(150))).toHaveLength(100);
  });
});

describe("formatZodError", () => {
  it("reads Zod 4 .issues", () => {
    const r = z.array(z.object({ a: z.string() })).safeParse([{ a: 1 }]);
    expect(formatZodError(r.error)).toEqual([{ field: "0.a", message: expect.any(String) }]);
  });
  it("still accepts a Zod-3 style .errors list", () => {
    expect(formatZodError({ errors: [{ path: ["x", 1], message: "bad" }] })).toEqual([{ field: "x.1", message: "bad" }]);
  });
  it("never throws on odd input", () => {
    expect(formatZodError(undefined)).toEqual([]);
  });
});

describe("billingGuard helpers", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("collects query, body, array element and item comp_codes", () => {
    expect(collectRequestedComps({ query: { comp_code: "A" }, body: { comp_code: "B", items: [{ comp_code: "C" }], order_details: [{ comp_code: "D" }] } }))
      .toEqual(["A", "B", "C", "D"]);
    expect(collectRequestedComps({ query: {}, body: [{ comp_code: "A" }, { comp_code: " A " }, { comp_code: "B" }, null] }))
      .toEqual(["A", "B"]);
    expect(collectRequestedComps({ query: { comp_code: ["A", "B"] }, body: undefined })).toEqual(["A", "B"]);
    expect(collectRequestedComps({ query: {}, body: { comp_code: { $ne: null } } })).toEqual(["[object]"]); // never stringified
    expect(collectRequestedComps({ query: {}, body: {} })).toEqual([]);
  });

  it("mode defaults to log; only 'enforce' enforces", () => {
    vi.stubEnv("BILLING_GUARD", "");
    expect(getGuardMode()).toBe("log");
    vi.stubEnv("BILLING_GUARD", "ENFORCE");
    expect(getGuardMode()).toBe("enforce");
    vi.stubEnv("BILLING_GUARD", "nonsense");
    expect(getGuardMode()).toBe("log");
  });
});

describe("createLoginLimiter (injected clock)", () => {
  function fakeRes() {
    const res = { statusCode: 200, headers: {}, body: null };
    res.set = (k, v) => ((res.headers[k] = v), res);
    res.status = (s) => ((res.statusCode = s), res);
    res.json = (b) => ((res.body = b), res.end());
    res.end = () => res;
    return res;
  }
  function attempt(limiter, status, { ip = "1.1.1.1", user = "u" } = {}) {
    const req = { ip, body: { user_name: user } };
    const res = fakeRes();
    let passed = false;
    limiter(req, res, () => {
      passed = true;
    });
    if (passed) res.status(status).end();
    return passed ? status : res.statusCode;
  }

  it("counts only 401s inside the window", () => {
    vi.stubEnv("LOGIN_FAIL_LIMIT", "2");
    vi.stubEnv("LOGIN_FAIL_WINDOW_MIN", "1");
    let t = 0;
    const limiter = createLoginLimiter({ now: () => t });
    expect(attempt(limiter, 401)).toBe(401);
    expect(attempt(limiter, 500)).toBe(500); // not counted
    expect(attempt(limiter, 401)).toBe(401);
    expect(attempt(limiter, 200)).toBe(429);
    t = 60_000;
    expect(attempt(limiter, 200)).toBe(200);
    vi.unstubAllEnvs();
  });
});
