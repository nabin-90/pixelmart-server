import cors from "cors";
import express from "express";

import { env } from "./config/env.js";
import adminProductRoutes from "./routes/admin-product.routes.js";
import adminSellerApplicationRoutes from "./routes/admin-seller-application.routes.js";
import adminUserRoutes from "./routes/admin-user.routes.js";
import authRoutes from "./routes/auth.routes.js";
import cartRoutes from "./routes/cart.routes.js";
import checkoutRoutes from "./routes/checkout.routes.js";
import categoryRoutes from "./routes/category.routes.js";
import healthRoutes from "./routes/health.routes.js";
import adminReviewRoutes from "./routes/admin-review.routes.js";
import orderRoutes from "./routes/order.routes.js";
import productRoutes from "./routes/product.routes.js";
import reviewRoutes from "./routes/review.routes.js";
import sellerApplicationRoutes from "./routes/seller-application.routes.js";
import sellerProfileRoutes from "./routes/seller-profile.routes.js";
import sellerProductRoutes from "./routes/seller-product.routes.js";
import adminOrderRoutes from "./routes/admin-order.routes.js";
import adminPaymentRoutes from "./routes/admin-payment.routes.js";
import sellerReviewRoutes from "./routes/seller-review.routes.js";
import sellerSalesRoutes from "./routes/seller-sales.routes.js";
import aiRoutes from "./routes/ai.routes.js";
import statsRoutes from "./routes/stats.routes.js";
import stripeWebhookRoutes from "./routes/stripe-webhook.routes.js";
import errorHandler from "./middleware/error-handler.js";
import { connectDB } from "./config/db.js";
import notFound from "./middleware/not-found.js";

const app = express();

app.disable("x-powered-by");

// CORS: explicit allow-list only (never a wildcard, since credentials
// are supported). Requests without an Origin header (server-to-server
// calls, terminal clients) are unaffected.
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (env.clientUrls.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  })
);

// Health/root routes run BEFORE database initialization so the
// structured health response (200 connected / 503 disconnected)
// survives even when MongoDB is unreachable. The health
// controller itself awaits connectDB (see health.controller.js).
app.use("/", healthRoutes);

// Serverless-safe database initialization: server.js connects at
// boot for local runs, but Vercel only imports this app — so the
// first request on each warm instance lazily connects here.
// connectDB caches one in-flight promise + client per process, so
// concurrent first requests share a single connection attempt and
// later requests reuse it. Failures never reach controllers.
app.use(async (req, _res, next) => {
  try {
    await connectDB();
    next();
  } catch {
    console.error("Database connection failed");
    const err = new Error("Database unavailable");
    // Ordinary APIs: sanitized 503. The Stripe webhook keeps its
    // existing contract — 500 so Stripe retries delivery.
    err.statusCode = req.path.startsWith("/api/stripe") ? 500 : 503;
    next(err);
  }
});

// Webhook next: signature verification needs the raw body bytes,
// before the global JSON parser consumes the request.
app.use("/api/stripe", stripeWebhookRoutes);

app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use("/api/auth", authRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/products", productRoutes);
app.use("/api/seller/products", sellerProductRoutes);
app.use("/api/admin/products", adminProductRoutes);
app.use("/api/admin/users", adminUserRoutes);
app.use("/api/sellers", sellerProfileRoutes);
app.use("/api/seller-applications", sellerApplicationRoutes);
app.use("/api/admin/seller-applications", adminSellerApplicationRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/checkout", checkoutRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/seller/reviews", sellerReviewRoutes);
app.use("/api/seller", sellerSalesRoutes);
app.use("/api/admin/orders", adminOrderRoutes);
app.use("/api/admin/payments", adminPaymentRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/admin/reviews", adminReviewRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
