// Global test guard: any attempt to reach the production host fails the run.
import http from "node:http";
import https from "node:https";
import net from "node:net";

const FORBIDDEN = /ezbiz\.co\.in/i;

function hostOf(args) {
  const a = args[0];
  if (typeof a === "string") return a;
  if (a instanceof URL) return a.href;
  if (a && typeof a === "object") return `${a.host || ""} ${a.hostname || ""} ${a.href || ""}`;
  return "";
}

function guard(mod, name) {
  const orig = mod[name];
  mod[name] = function guarded(...args) {
    if (FORBIDDEN.test(hostOf(args))) {
      throw new Error("TEST GUARD: production host ezbiz.co.in must never be called from tests");
    }
    return orig.apply(this, args);
  };
}

guard(http, "request");
guard(http, "get");
guard(https, "request");
guard(https, "get");
guard(net, "connect");
guard(net, "createConnection");

if (typeof globalThis.fetch === "function") {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input?.url || String(input);
    if (FORBIDDEN.test(url)) {
      return Promise.reject(new Error("TEST GUARD: production host ezbiz.co.in must never be called from tests"));
    }
    return origFetch(input, init);
  };
}
