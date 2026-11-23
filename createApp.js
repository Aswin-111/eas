// createApp.js — builds the Express app WITHOUT connecting to Mongo or
// listening, so tests can import it. app.js is the runtime entry point.
import express from "express";
import cors from "cors";
import indexRoutes from "./routes/index.js";

// 40 MB only for the VB6 master-sync uploads; everything else is small.
const BIG_BODY_PATHS = new Set(["/sync-itemmast", "/sync-custmast", "/sync-usermast"]);
const bigJson = express.json({ limit: "40mb" });
const smallJson = express.json({ limit: "2mb" });

export function normalisePath(path) {
  return String(path || "").toLowerCase().replace(/\/+$/, "");
}

export function sendError(res, status, message, extra = {}) {
  return res.status(status).json({ msg: message, message, ...extra });
}

export function createApp() {
  const app = express();

  // The API sits behind a reverse proxy (needed for correct client IPs).
  app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));

  app.use(
    cors({
      origin: "*",
      methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
    })
  );

  // Express routing ignores case and trailing slashes, so the lookup must too.
  app.use((req, res, next) =>
    (BIG_BODY_PATHS.has(normalisePath(req.path)) ? bigJson : smallJson)(req, res, next)
  );

  app.use("/", indexRoutes);

  app.get("/test", (req, res) => res.send("done"));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === "entity.too.large") {
      return sendError(res, 413, "Payload too large");
    }
    if (err instanceof SyntaxError && "body" in err) {
      return sendError(res, 400, "Invalid JSON body");
    }
    console.error(`[error] ${req.method} ${req.path}:`, err);
    return sendError(res, 500, "Internal server error");
  });

  return app;
}

export default createApp;
