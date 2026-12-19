import { env } from "../config/env.js";

// Centralized error handler. Responses use one consistent JSON shape
// and never include stack traces or internal details. Full errors are
// logged on the server in development only.
export default function errorHandler(err, req, res, next) {
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || "Internal Server Error";

  if (err.type === "entity.too.large") {
    statusCode = 413;
    message = "Request body too large";
  } else if (err instanceof SyntaxError && "body" in err) {
    statusCode = 400;
    message = "Invalid JSON in request body";
  }

  if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode >= 600) {
    statusCode = 500;
  }

  if (statusCode >= 500) {
    message = "Internal Server Error";
    if (!env.isProduction) {
      console.error(err);
    }
  }

  res.status(statusCode).json({
    success: false,
    message,
  });
}
