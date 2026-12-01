import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { loadSession } from "./auth.js";
import type { Db } from "./db.js";
import { makeProvider, type ExplanationProvider } from "./advising/llm.js";
import { adminRoutes } from "./routes/admin.js";
import { coreRoutes } from "./routes/core.js";
import { reviewRoutes } from "./routes/reviews.js";
import { studentRoutes } from "./routes/students.js";

export interface AppDeps {
  db: Db;
  provider?: ExplanationProvider;
  today?: () => string;
  quiet?: boolean;
}

export interface AppContext {
  db: Db;
  provider: ExplanationProvider;
  today: () => string;
}

/** Replaces identifiers in paths so routine logs carry no student or record IDs. */
function redactPath(p: string): string {
  return p.split("?")[0].replace(/\/(S|L)\d{3,}\b/g, "/:student").replace(/\/(ans|rev|imp|ver)_[0-9a-f]+/g, "/:id");
}

export function createApp(deps: AppDeps) {
  const ctx: AppContext = {
    db: deps.db,
    provider: deps.provider ?? makeProvider(),
    today: deps.today ?? (() => process.env.APP_TODAY || new Date().toISOString().slice(0, 10)),
  };
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "15mb" }));
  app.use(cookieParser());
  app.use((req, res, next) => {
    req.db = ctx.db;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    if (!deps.quiet) {
      const t = Date.now();
      // Routine log line: method, redacted path, status, duration. No bodies, names or questions.
      res.on("finish", () => console.log(`${req.method} ${redactPath(req.originalUrl)} ${res.statusCode} ${Date.now() - t}ms`));
    }
    next();
  });
  app.use(loadSession);

  app.use("/api", coreRoutes(ctx));
  app.use("/api/students", studentRoutes(ctx));
  app.use("/api/reviews", reviewRoutes(ctx));
  app.use("/api/admin", adminRoutes(ctx));
  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

  const dist = path.resolve("dist");
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("Unhandled error:", err instanceof Error ? err.message : "unknown");
    res.status(500).json({ error: "Something went wrong. Please try again." });
  });
  return app;
}
