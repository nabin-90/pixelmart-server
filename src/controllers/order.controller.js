import * as checkout from "../services/checkout.service.js";
import {
  openStoredFileStream,
  sanitizeOriginalName,
} from "../services/product-file.service.js";

// Thin checkout/order controllers. Buyer identity comes only from
// req.user (verified token + database record); prices are always
// recomputed server-side from current product data.

export async function createCheckout(req, res, next) {
  try {
    const { order, created } = await checkout.checkout(
      req.user.id,
      req.body
    );
    res.status(created ? 201 : 200).json({
      success: true,
      message: "Order created successfully",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function createCheckoutSession(req, res, next) {
  try {
    const result = await checkout.createCheckoutSession(
      req.user.id,
      req.params.id
    );
    res.status(200).json({
      success: true,
      message: result.paid
        ? "Order is already paid"
        : "Checkout session created successfully",
      data: { url: result.url, order: result.order },
    });
  } catch (err) {
    next(err);
  }
}

export async function listMyOrders(req, res, next) {
  try {
    const orders = await checkout.listMyOrders(req.user.id);
    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: orders,
    });
  } catch (err) {
    next(err);
  }
}

export async function downloadOrderItem(req, res, next) {
  let stream = null;
  try {
    const resolved = await checkout.resolvePaidOrderDownload(
      req.user.id,
      req.params.orderId,
      req.params.productId
    );

    // Record download activity for buyer statistics. Best-effort:
    // entitlement and file existence already passed, and a tracking
    // failure must never block the buyer's download.
    try {
      await checkout.markOrderItemDownloaded(
        req.user.id,
        req.params.orderId,
        req.params.productId
      );
    } catch {
      // Intentionally ignored — statistics only.
    }

    stream = openStoredFileStream(resolved.digitalFile.fileId);

    const safeFilename = sanitizeOriginalName(
      resolved.digitalFile.originalName || "download"
    ).replace(/["\\]/g, "");
    res.setHeader(
      "Content-Type",
      resolved.digitalFile.mimeType ||
        resolved.storedFile.contentType ||
        "application/octet-stream"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`
    );
    res.setHeader("Content-Length", resolved.storedFile.length);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");

    stream.on("error", (err) => {
      if (!res.headersSent) {
        next(err);
      } else {
        res.destroy(err);
      }
    });
    res.on("close", () => {
      if (stream && !stream.destroyed) stream.destroy();
    });

    stream.pipe(res);
  } catch (err) {
    if (stream && !stream.destroyed) stream.destroy();
    next(err);
  }
}

export async function getMyOrder(req, res, next) {
  try {
    const order = await checkout.getMyOrder(req.user.id, req.params.id);
    res.status(200).json({
      success: true,
      message: "Order fetched successfully",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}
