// Where the HTTP server listens. HOST defaults to 0.0.0.0 (all interfaces);
// production behind nginx can set HOST=127.0.0.1 so port 8080 is never
// reachable from outside.
export function listenAddress(env = process.env) {
  const host = String(env.HOST ?? "").trim() || "0.0.0.0";
  const port = Number(env.PORT || 8080);
  return { host, port };
}

/** Starts `app` on HOST:PORT; resolves with the server once listening. */
export function startServer(app, env = process.env) {
  const { host, port } = listenAddress(env);
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.once("error", reject);
  });
}
