import { describe, it, expect } from "vitest";
import express from "express";
import { listenAddress, startServer } from "../../config/listen.js";

const close = (server) => new Promise((r) => server.close(r));

describe("HOST / PORT listen address", () => {
  it("defaults to 0.0.0.0:8080; HOST and PORT override; blank HOST is the default", () => {
    expect(listenAddress({})).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(listenAddress({ HOST: "127.0.0.1", PORT: "9090" })).toEqual({ host: "127.0.0.1", port: 9090 });
    expect(listenAddress({ HOST: "  " }).host).toBe("0.0.0.0");
  });

  it("binds to the given host", async () => {
    const app = express();
    const local = await startServer(app, { HOST: "127.0.0.1", PORT: "0" });
    expect(local.address().address).toBe("127.0.0.1");
    await close(local);
    const all = await startServer(app, { PORT: "0" });
    expect(all.address().address).toBe("0.0.0.0");
    await close(all);
  });

  it("keeps idle connections longer than clients do (Dart HttpClient: 15 s)", async () => {
    const server = await startServer(express(), { HOST: "127.0.0.1", PORT: "0" });
    expect(server.keepAliveTimeout).toBeGreaterThan(15_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    await close(server);
  });

  it("a host that can't be bound rejects instead of hanging", async () => {
    await expect(startServer(express(), { HOST: "203.0.113.1", PORT: "0" })).rejects.toThrow();
  });
});
