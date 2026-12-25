import { connectDB, pingDB } from "../config/db.js";
import { env } from "../config/env.js";

export async function getHealth(req, res) {
  let databaseStatus = "disconnected";
  try {
    // Mounted before the DB-init middleware, so initialize here:
    // on Vercel (app-only entry) this first health check performs
    // the lazy connect; failures keep the structured 503 shape.
    await connectDB();
    await pingDB();
    databaseStatus = "connected";
  } catch {
    console.error("Database connection failed");
    databaseStatus = "disconnected";
  }

  const isHealthy = databaseStatus === "connected";

  res.status(isHealthy ? 200 : 503).json({
    success: isHealthy,
    message: isHealthy
      ? "PixelMart API is healthy"
      : "PixelMart API is running but the database is unavailable",
    server: {
      status: "running",
      environment: env.nodeEnv,
      uptimeSeconds: Math.round(process.uptime()),
    },
    database: {
      status: databaseStatus,
    },
    timestamp: new Date().toISOString(),
  });
}

export function getRoot(req, res) {
  res.status(200).json({
    success: true,
    message: "Welcome to the PixelMart API",
    data: {
      name: "PixelMart API",
      status: "running",
      health: "/api/health",
    },
    timestamp: new Date().toISOString(),
  });
}
