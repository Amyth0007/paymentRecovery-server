/**
 * ============================================================================
 * FILES ROUTES  —  image upload and protected download
 * ============================================================================
 *
 * REQUEST FLOW
 *   app.ts (mounted at /api/v1/files)
 *     └─► files.routes.ts   auth guards, multer (memory), purpose -> module check
 *           └─► files.service.ts   Cloudinary or local disk + file_assets row
 *
 * GUARDS ON EVERY ROUTE
 *   requireAuth -> requirePasswordChanged -> requireTenant -> rejectMismatchedOrganization
 *   (no role list: any org user may upload; access is decided by the file's purpose)
 *
 * ENDPOINTS (under /api/v1/files)
 *   POST /upload           multipart: file=<image>, purpose=<FILE_PURPOSES>
 *                          -> 201 { id, purpose, originalFilename, mimeType, sizeBytes, createdAt }
 *   GET  /:id/download     -> the image bytes, a sandboxed inline view, or a 302 to Cloudinary
 *        ?inline=true      proxy the bytes with Content-Disposition: inline
 *
 * TYPICAL USE
 *   Web app uploads a visit photo  ->  { id: "f1…" }
 *   then sends that id in another request, e.g. POST /recovery-assignments/:id/visits
 *   { fileAssetIds: ["f1…"] }; later <img src="/api/v1/files/f1…/download?inline=true">.
 * ============================================================================
 */
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { usesActionPermissions, type AuthConfig } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { MAX_FILE_SIZE_BYTES, resolveImageMimeType, uploadParamsSchema } from "./files.schemas.js";
import { getFileAsset, saveUploadedFile } from "./files.service.js";
import { assertModuleAccess, assertModuleEnabled } from "../../common/middleware/module-guards.js";
import type { ModuleKey } from "../organizations/module-registry.js";
import type { Purpose } from "./files.service.js";
import { effectiveUserAccess } from "../users/user-access.service.js";

/**
 * Which org module must be enabled (and accessible to the user) to upload or
 * download a file of each purpose. Example: a "visit_evidence" photo needs "recovery".
 */
const PURPOSE_MODULE: Partial<Record<Purpose, ModuleKey>> = {
  invoice_document: "invoices",
  acknowledgement_evidence: "invoices",
  payment_support: "payments",
  visit_evidence: "recovery",
  commitment_evidence: "commitments",
  attendance_photo: "attendance",
  attendance_correction: "attendance",
  visitor_registration: "visitors",
  job_work_document: "job_work",
};

/**
 * Attendance photos belong to every staff member's own clock-in / correction (self-service), so
 * only the organization switch is checked here; who may SEE someone else's photo is decided by the
 * per-person check in the download route.
 */
const SELF_SERVICE_PURPOSES = new Set<Purpose>(["attendance_photo", "attendance_correction"]);

async function assertPurposeModule(req: import("express").Request, purpose: Purpose) {
  const requiredModule = PURPOSE_MODULE[purpose];
  if (!requiredModule) return;
  if (SELF_SERVICE_PURPOSES.has(purpose))
    await assertModuleEnabled(req.auth!.organizationId!, requiredModule);
  else await assertModuleAccess(req.auth!.organizationId!, requiredModule, req.auth);
}

/**
 * multer config: keep the file in memory (req.file.buffer), max 10 MB, images only.
 * The fileFilter also normalises the MIME type (e.g. octet-stream "x.heic" -> "image/heic").
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    const imageMimeType = resolveImageMimeType(file.mimetype, file.originalname);
    const extension = file.originalname.toLowerCase().split(".").pop();
    if (imageMimeType) {
      file.mimetype = imageMimeType;
      cb(null, true);
    } else if ((file.mimetype || "").toLowerCase() === "application/pdf" || extension === "pdf") {
      file.mimetype = "application/pdf";
      cb(null, true);
    } else {
      cb(
        new AppError(
          "VALIDATION_ERROR",
          "Only image files are accepted; PDF and other documents are not supported",
          400,
        ),
      );
    }
  },
});

/**
 * Runs multer for a single "file" field and maps the "too large" multer error to
 * our envelope: 413 VALIDATION_ERROR "Image must be 10 MB or smaller".
 */
const uploadSingleImage: RequestHandler = (req, res, next) => {
  upload.single("file")(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return next(
        new AppError(
          "VALIDATION_ERROR",
          `Image must be ${Math.round(MAX_FILE_SIZE_BYTES / (1024 * 1024))} MB or smaller`,
          413,
        ),
      );
    }
    next(error);
  });
};

/** Builds the /api/v1/files router. */
export function createFilesRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  router.use(requireAuth, requirePasswordChanged, requireTenant, rejectMismatchedOrganization);

  /**
   * POST /api/v1/files/upload   (multipart/form-data)
   *   file=@shop.jpg  purpose=visit_evidence
   *
   * STEPS
   *   1. multer reads + filters the image into memory.
   *   2. Require a file; Zod-validate `purpose`.
   *   3. The module behind the purpose must be enabled for the org/user (403 otherwise).
   *   4. saveUploadedFile -> Cloudinary or disk, file_assets row, audit log.
   *
   * Response 201: { success: true, data: { id: "f1…", purpose: "visit_evidence",
   *   originalFilename: "shop.jpg", mimeType: "image/jpeg", sizeBytes: 245760, createdAt: "…" } }
   * Errors: 400 VALIDATION_ERROR (no file / not an image / bad purpose), 413 too large,
   *         502 UPLOAD_FAILED (Cloudinary).
   */
  router.post(
    "/upload",
    uploadSingleImage,
    asyncHandler(async (req, res) => {
      if (!req.file) {
        throw new AppError("VALIDATION_ERROR", "A file is required", 400);
      }
      const parsed = uploadParamsSchema.parse(req.body);
      if (req.file.mimetype === "application/pdf" && parsed.purpose !== "job_work_document") {
        throw new AppError("VALIDATION_ERROR", "Only image files are accepted; PDF and other documents are not supported", 400);
      }
      await assertPurposeModule(req, parsed.purpose);
      const result = await saveUploadedFile(
        req.auth!,
        req.auth!.organizationId!,
        parsed.purpose,
        req.file,
        requestMeta(req),
      );
      sendSuccess(res, result, undefined, 201);
    }),
  );

  /**
   * GET /api/v1/files/:id/download[?inline=true]
   *
   * STEPS
   *   1. Load the file row of the caller's org (404 otherwise).
   *   2. Check the module behind its purpose is accessible.
   *   3. Attendance photos are private: only the uploader, an org_admin, or a user
   *      with attendance.view_all / adjust / review_corrections may see them (403).
   *   4. Send the content in one of three ways:
   *        a. attendance photo   -> always proxied inline, short cache (60 s)
   *        b. ?inline=true       -> proxied inline inside a CSP sandbox (safe for <img>/<iframe>)
   *        c. default            -> 302 to Cloudinary, or stream the local file
   *
   * Example: GET /api/v1/files/f1…/download -> 302 Location: https://res.cloudinary.com/…/shop.jpg
   */
  router.get(
    "/:id/download",
    asyncHandler(async (req, res) => {
      const { fileAsset, absolutePath } = await getFileAsset(
        req.auth!.organizationId!,
        req.params.id as string,
      );
      // Attendance photos (selfies at clock-in) get the strict per-person check below.
      const attendanceFile =
        fileAsset.purpose === "attendance_photo" || fileAsset.purpose === "attendance_correction";
      await assertPurposeModule(req, fileAsset.purpose as Purpose);
      if (
        attendanceFile &&
        fileAsset.uploadedBy?.toString() !== req.auth!.userId &&
        req.auth!.role !== "org_admin"
      ) {
        const access = usesActionPermissions(req.auth!)
          ? await effectiveUserAccess(req.auth!.userId)
          : null;
        const canReviewEvidence =
          access?.actions.some((permission) =>
            ["attendance.view_all", "attendance.adjust", "attendance.review_corrections"].includes(
              permission,
            ),
          ) ?? false;
        if (!canReviewEvidence)
          throw new AppError(
            "FORBIDDEN",
            "Attendance photos are only available to the employee and authorized attendance reviewers",
            403,
          );
      }
      // (a) Attendance photo: proxy the bytes so the Cloudinary URL is never exposed.
      if (attendanceFile) {
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Cache-Control", "private, max-age=60");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (fileAsset.storageUrl) {
          const upstream = await fetch(fileAsset.storageUrl);
          if (!upstream.ok)
            throw new AppError(
              "FILE_CONTENT_UNAVAILABLE",
              "Attendance photo could not be loaded",
              502,
            );
          res.setHeader("Content-Type", fileAsset.mimeType);
          res.send(Buffer.from(await upstream.arrayBuffer()));
          return;
        }
        if (!absolutePath)
          throw new AppError("NOT_FOUND", "Attendance photo content was not found", 404);
        res.setHeader("Content-Type", fileAsset.mimeType);
        res.sendFile(absolutePath);
        return;
      }
      // (b) Inline preview: proxied; the CSP sandbox stops any script in the content running.
      if (req.query.inline === "true") {
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader(
          "Content-Security-Policy",
          "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        );
        if (fileAsset.storageUrl) {
          const upstream = await fetch(fileAsset.storageUrl);
          if (!upstream.ok) {
            throw new AppError(
              "FILE_CONTENT_UNAVAILABLE",
              `Cloudinary returned ${upstream.status} for this file`,
              502,
            );
          }
          res.setHeader("Content-Type", upstream.headers.get("content-type") || fileAsset.mimeType);
          res.send(Buffer.from(await upstream.arrayBuffer()));
          return;
        }
        if (!absolutePath) throw new AppError("NOT_FOUND", "File content was not found", 404);
        res.setHeader("Content-Type", fileAsset.mimeType);
        res.sendFile(absolutePath);
        return;
      }
      // (c) Default: let the browser fetch from Cloudinary directly, or stream from disk.
      if (fileAsset.storageUrl) {
        res.redirect(fileAsset.storageUrl);
        return;
      }
      if (!absolutePath) throw new AppError("NOT_FOUND", "File content was not found", 404);
      res.setHeader("Content-Type", fileAsset.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      );
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${encodeURIComponent(fileAsset.originalFilename)}"`,
      );
      res.sendFile(absolutePath);
    }),
  );

  return router;
}
