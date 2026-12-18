import { Router } from "express";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import {
  beginCompanyExport,
  EXPORT_MAX_DURATION_MS,
  streamCompanyExport,
  type ExportSink,
} from "./company-export.service.js";

const router = Router();

// OWNER only: this is the whole company's data, including money and people.
// The company comes from the verified token, never from the request.
router.get(
  "/company-data",
  requireAuth,
  requireRole("OWNER"),
  async (request, response, next) => {
    const { companyId, userId } = request.auth!;

    const release = beginCompanyExport(companyId);
    if (!release) {
      next(
        new AppError(
          "EXPORT_IN_PROGRESS",
          "An export is already running. Wait for it to finish, then try again.",
          429,
        ),
      );
      return;
    }

    const startedAt = Date.now();
    const now = new Date(startedAt);
    const filename = `aera-export-${now.toISOString().slice(0, 10)}.json`;

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Export time limit reached")),
      EXPORT_MAX_DURATION_MS,
    );
    response.on("close", () => {
      if (!response.writableFinished) {
        controller.abort(new Error("Client disconnected"));
      }
    });

    let headersSet = false;
    const sink: ExportSink = {
      write(chunk) {
        if (!headersSet) {
          headersSet = true;
          response.status(200);
          response.setHeader("Content-Type", "application/json; charset=utf-8");
          response.setHeader(
            "Content-Disposition",
            `attachment; filename="${filename}"`,
          );
          response.setHeader("Cache-Control", "no-store");
        }
        if (response.destroyed || response.writableEnded) {
          return Promise.reject(new Error("Client disconnected"));
        }
        if (response.write(chunk)) {
          return Promise.resolve();
        }
        // Honour backpressure so a slow phone cannot make the server buffer
        // the whole export in memory.
        return new Promise<void>((resolve, reject) => {
          function onDrain() {
            cleanup();
            resolve();
          }
          function onClose() {
            cleanup();
            reject(new Error("Client disconnected"));
          }
          function cleanup() {
            response.off("drain", onDrain);
            response.off("close", onClose);
          }
          response.on("drain", onDrain);
          response.on("close", onClose);
        });
      },
    };

    try {
      const counts = await streamCompanyExport(companyId, sink, {
        signal: controller.signal,
        now,
      });
      response.end();
      // Counts and timing only: never the exported content.
      logger.info(
        { companyId, userId, counts, durationMs: Date.now() - startedAt },
        "Company data export completed",
      );
    } catch (error) {
      if (!response.headersSent) {
        next(error);
        return;
      }
      logger.warn(
        { err: error, companyId, userId, durationMs: Date.now() - startedAt },
        "Company data export stopped before completion",
      );
      // The status line is already sent; cutting the connection leaves
      // truncated JSON, which can never be mistaken for a finished export.
      response.destroy();
    } finally {
      clearTimeout(timer);
      release();
    }
  },
);

export const exportRouter = router;
