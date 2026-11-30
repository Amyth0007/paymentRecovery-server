/**
 * ============================================================================
 * FILES SERVICE  —  stores uploaded images and looks them up for download
 * ============================================================================
 *
 * WHERE IT SITS
 *   files.routes.ts  (POST /api/v1/files/upload, GET /api/v1/files/:id/download)
 *   visitor.routes.ts (public visitor uploads -> savePublicVisitorUpload)
 *     └─► files.service.ts (this file)
 *           ├─► Cloudinary  (when CLOUDINARY_* env vars are all set)
 *           ├─► local disk  uploads/<orgId>/<purpose>/<uuid>.<ext>   (otherwise)
 *           └─► PostgreSQL  file_assets (metadata row) + audit_logs
 *
 * UPLOAD FLOW
 *   1. multer (files.routes.ts) keeps the image in memory: req.file.buffer
 *   2. Cloudinary configured?
 *        yes -> signed upload: sha1("folder=<f>&timestamp=<t><API_SECRET>")
 *               POST https://api.cloudinary.com/v1_1/<cloud>/auto/upload
 *               keep secure_url + public_id      (storage_path = "")
 *        no  -> write the buffer to uploads/<orgId>/<purpose>/<random uuid><ext>
 *               keep the RELATIVE path            (storage_url = null)
 *   3. INSERT file_assets row -> its id is what other modules reference
 *      (visit.fileAssetIds, invoice.primaryFileAssetId, ...)
 *
 * DOWNLOAD FLOW
 *   getFileAsset(org, id) -> row + absolute disk path (or null for Cloudinary files);
 *   the route then redirects / proxies / streams it.
 * ============================================================================
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { loadEnv } from "../../config/env.js";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { and, eq } from "drizzle-orm";
import { isUuid } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import { fileAssets, type FILE_PURPOSES } from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";

/** Absolute root of local uploads, e.g. "/app/uploads". */
const UPLOAD_ROOT = path.resolve(process.cwd(), "uploads");

/** One of FILE_PURPOSES, e.g. "visit_evidence". */
export type Purpose = (typeof FILE_PURPOSES)[number];

/**
 * Creates (if needed) and returns the local folder for an org + purpose.
 * Example: ensureUploadDir("org1…", "visit_evidence") -> "/app/uploads/org1…/visit_evidence"
 */
export async function ensureUploadDir(organizationId: string, purpose: string): Promise<string> {
  const dir = path.join(UPLOAD_ROOT, organizationId, purpose);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Stores an authenticated user's upload and records it (see UPLOAD FLOW above).
 *
 * EXAMPLE
 *   input:  purpose "visit_evidence",
 *           file { originalname: "shop.jpg", mimetype: "image/jpeg", size: 245760, buffer: <…> }
 *   output: { id: "f1…", purpose: "visit_evidence", originalFilename: "shop.jpg",
 *             mimeType: "image/jpeg", sizeBytes: 245760, createdAt: 2026-11-29T… }
 *   errors: 502 UPLOAD_FAILED (Cloudinary rejected the upload)
 */
export async function saveUploadedFile(
  actor: AuthContext,
  organizationId: string,
  purpose: Purpose,
  file: Express.Multer.File,
  meta: RequestMeta,
) {
  const env = loadEnv();
  let storagePath = "";
  let storageUrl: string | null = null;
  let cloudinaryPublicId: string | null = null;

  if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) {
    // Signed Cloudinary upload: the signature proves we know the API secret
    // without sending it. Params signed: folder + timestamp (alphabetical).
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `paymentRecovery/${organizationId}/${purpose}`;
    const signature = createHash("sha1")
      .update(`folder=${folder}&timestamp=${timestamp}${env.CLOUDINARY_API_SECRET}`)
      .digest("hex");
    const body = new FormData();
    // Copy into a standalone ArrayBuffer (a Node Buffer may be a view into a larger pool).
    const uploadBytes = new Uint8Array(file.buffer.byteLength);
    uploadBytes.set(file.buffer);
    body.append("file", new Blob([uploadBytes.buffer as ArrayBuffer]), file.originalname);
    body.append("api_key", env.CLOUDINARY_API_KEY);
    body.append("timestamp", String(timestamp));
    body.append("folder", folder);
    body.append("signature", signature);
    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/auto/upload`,
      { method: "POST", body },
    );
    const result = (await response.json()) as {
      secure_url?: string;
      public_id?: string;
      error?: { message?: string };
    };
    if (!response.ok || !result.secure_url || !result.public_id) {
      throw new AppError("UPLOAD_FAILED", result.error?.message || "Cloudinary upload failed", 502);
    }
    storageUrl = result.secure_url;
    cloudinaryPublicId = result.public_id;
  } else {
    // Local fallback: random file name so user-supplied names never touch the path.
    const targetDir = await ensureUploadDir(organizationId, purpose);
    const ext = path.extname(file.originalname);
    const storedName = `${randomUUID()}${ext}`;
    const fullPath = path.join(targetDir, storedName);
    await fs.writeFile(fullPath, file.buffer);
    storagePath = path.join(organizationId, purpose, storedName);
  }

  const [fileAsset] = await db
    .insert(fileAssets)
    .values({
      organizationId,
      purpose,
      originalFilename: file.originalname.trim(),
      mimeType: file.mimetype,
      sizeBytes: file.size,
      storagePath,
      storageUrl,
      cloudinaryPublicId,
      uploadedBy: actor.userId,
    })
    .returning();
  if (!fileAsset) throw new Error("File asset insert returned no row");

  await recordAudit({
    actor,
    action: "file.uploaded",
    entityType: "file",
    entityId: fileAsset.id,
    organizationId,
    after: { purpose, filename: file.originalname, sizeBytes: file.size },
    meta,
  });

  return {
    id: fileAsset.id,
    purpose: fileAsset.purpose,
    originalFilename: fileAsset.originalFilename,
    mimeType: fileAsset.mimeType,
    sizeBytes: fileAsset.sizeBytes,
    createdAt: fileAsset.createdAt,
  };
}

/**
 * Finds a file of the caller's org. `fileAsset` is the file_assets row (`id` instead of the
 * former Mongoose `_id`). Non-UUID ids short-circuit to 404 without querying.
 *
 * Example:
 *   getFileAsset("org1…", "f1…")
 *   -> { fileAsset: { id: "f1…", purpose: "invoice_document", mimeType: "image/png",
 *                     storagePath: "org1…/invoice_document/7c1e….png", storageUrl: null, ... },
 *        absolutePath: "/app/uploads/org1…/invoice_document/7c1e….png" }
 *   Cloudinary file -> absolutePath: null, fileAsset.storageUrl: "https://res.cloudinary.com/…"
 *   errors: 404 NOT_FOUND "File asset not found"
 */
export async function getFileAsset(organizationId: string, fileId: string) {
  const [fileAsset] =
    isUuid(fileId) && isUuid(organizationId)
      ? await db
          .select()
          .from(fileAssets)
          .where(and(eq(fileAssets.id, fileId), eq(fileAssets.organizationId, organizationId)))
          .limit(1)
      : [];
  if (!fileAsset) {
    throw new AppError("NOT_FOUND", "File asset not found", 404);
  }
  const absolutePath = fileAsset.storagePath ? path.join(UPLOAD_ROOT, fileAsset.storagePath) : null;
  return {
    fileAsset,
    absolutePath,
  };
}

/**
 * Stores a pass-scoped public visitor image using the configured Cloudinary backend or local fallback.
 * Same flow as saveUploadedFile, but: purpose is always "visitor_registration",
 * there is no logged-in user (uploaded_by = null) and no audit entry.
 *
 * Example output: { id: "f9…", originalFilename: "id-card.jpg", mimeType: "image/jpeg",
 *                   sizeBytes: 182044 }
 *
 * NOTE: the Cloudinary / local-disk block duplicates saveUploadedFile; a shared
 * helper would remove the copy but was left as-is to keep this change comment-only.
 */
export async function savePublicVisitorUpload(organizationId: string, file: Express.Multer.File) {
  const env = loadEnv();
  let storagePath = "";
  let storageUrl: string | null = null;
  let cloudinaryPublicId: string | null = null;
  if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) {
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `paymentRecovery/${organizationId}/visitor_registration`;
    const signature = createHash("sha1")
      .update(`folder=${folder}&timestamp=${timestamp}${env.CLOUDINARY_API_SECRET}`)
      .digest("hex");
    const body = new FormData();
    const bytes = new Uint8Array(file.buffer.byteLength);
    bytes.set(file.buffer);
    body.append("file", new Blob([bytes.buffer as ArrayBuffer]), file.originalname);
    body.append("api_key", env.CLOUDINARY_API_KEY);
    body.append("timestamp", String(timestamp));
    body.append("folder", folder);
    body.append("signature", signature);
    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/auto/upload`,
      { method: "POST", body },
    );
    const result = (await response.json()) as {
      secure_url?: string;
      public_id?: string;
      error?: { message?: string };
    };
    if (!response.ok || !result.secure_url || !result.public_id)
      throw new AppError("UPLOAD_FAILED", result.error?.message || "Cloudinary upload failed", 502);
    storageUrl = result.secure_url;
    cloudinaryPublicId = result.public_id;
  } else {
    const targetDir = await ensureUploadDir(organizationId, "visitor_registration");
    const ext = path.extname(file.originalname);
    const storedName = `${randomUUID()}${ext}`;
    await fs.writeFile(path.join(targetDir, storedName), file.buffer);
    storagePath = path.join(organizationId, "visitor_registration", storedName);
  }
  const [asset] = await db
    .insert(fileAssets)
    .values({
      organizationId,
      purpose: "visitor_registration",
      originalFilename: file.originalname.trim(),
      mimeType: file.mimetype,
      sizeBytes: file.size,
      storagePath,
      storageUrl,
      cloudinaryPublicId,
      uploadedBy: null,
    })
    .returning();
  if (!asset) throw new AppError("UPLOAD_FAILED", "Visitor file record could not be created", 500);
  return {
    id: asset.id,
    originalFilename: asset.originalFilename,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
  };
}

/**
 * Removes a Job Work attachment that belongs to the caller's organization.
 * Cloudinary assets are destroyed for image and raw resource types; local files are unlinked.
 */
export async function deleteJobWorkFile(actor: AuthContext, organizationId: string, fileId: string, meta: RequestMeta) {
  const { fileAsset, absolutePath } = await getFileAsset(organizationId, fileId);
  if (fileAsset.purpose !== "job_work_document") {
    throw new AppError("FORBIDDEN", "This file cannot be removed from Job Work", 403);
  }
  const env = loadEnv();
  if (fileAsset.cloudinaryPublicId && env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHash("sha1")
      .update(`public_id=${fileAsset.cloudinaryPublicId}&timestamp=${timestamp}${env.CLOUDINARY_API_SECRET}`)
      .digest("hex");
    const body = new URLSearchParams({
      public_id: fileAsset.cloudinaryPublicId,
      timestamp: String(timestamp),
      api_key: env.CLOUDINARY_API_KEY,
      signature,
    });
    for (const resourceType of ["image", "raw"]) {
      await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${resourceType}/destroy`, { method: "POST", body });
    }
  }
  if (absolutePath) {
    await fs.unlink(absolutePath).catch(() => undefined);
  }
  await db.delete(fileAssets).where(and(eq(fileAssets.id, fileId), eq(fileAssets.organizationId, organizationId)));
  await recordAudit({
    actor,
    action: "file.deleted",
    entityType: "file",
    entityId: fileId,
    organizationId,
    before: { purpose: fileAsset.purpose, filename: fileAsset.originalFilename, publicId: fileAsset.cloudinaryPublicId },
    meta,
  });
}
