import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import multer from "multer";

import { MAX_FILE_SIZE_BYTES } from "../services/product-file.service.js";

// Multipart upload parsing for the digital-product file endpoint.
// Files stream to a temporary disk file (never fully in memory);
// the controller always unlinks the temp file after the GridFS
// store consumes it. The existing global express.json() 100kb
// limit does not apply to multipart bodies.
const storage = multer.diskStorage({
  destination: tmpdir(),
  filename: (req, file, callback) => {
    callback(null, `${randomUUID()}.upload`);
  },
});

const uploader = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
}).single("file");

export function uploadProductFile(req, res, next) {
  uploader(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        success: false,
        message: "File exceeds the maximum size of 100 MB",
      });
    }
    return res.status(400).json({
      success: false,
      message: "Invalid file upload",
    });
  });
}
