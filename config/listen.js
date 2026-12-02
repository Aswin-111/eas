// Where the HTTP server listens. HOST defaults to 0.0.0.0 (all interfaces);
// production behind nginx can set HOST=127.0.0.1 so port 8080 is never
// reachable from outside.
export function listenAddress(env = process.env) {
  const host = String(env.HOST ?? "").trim() || "0.0.0.0";
  const port = Number(env.PORT || 8080);
  return { host, port };
}

// Idle keep-alive connections stay open longer than any client keeps them
// (Dart's HttpClient: 15 s; Node's own default is only 5 s). Otherwise a
// client can reuse a socket the server has just closed, and a POST sent
// after a pause fails with "can't reach the server".
export const KEEP_ALIVE_MS = 65_000;

/** Starts `app` on HOST:PORT; resolves with the server once listening. */
export function startServer(app, env = process.env) {
  const { host, port } = listenAddress(env);
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.keepAliveTimeout = KEEP_ALIVE_MS;
    server.headersTimeout = KEEP_ALIVE_MS + 1000; // must exceed keepAliveTimeout
    server.once("error", reject);
  });
}
