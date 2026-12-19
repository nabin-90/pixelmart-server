import { closeDB, connectDB } from "./config/db.js";
import { env } from "./config/env.js";
import app from "./app.js";

let server = null;

async function startServer() {
  try {
    await connectDB();
  } catch (err) {
    console.error(`Failed to start PixelMart API: ${err.message}`);
    process.exit(1);
  }

  server = app.listen(env.port, () => {
    console.log(
      `PixelMart API listening on port ${env.port} (${env.nodeEnv})`
    );
  });

  server.on("error", (err) => {
    console.error(`Failed to start PixelMart API: ${err.code || err.message}`);
    process.exit(1);
  });
}

async function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeDB();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}

process.on("SIGINT", () => {
  shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

startServer();
