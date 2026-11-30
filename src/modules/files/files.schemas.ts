/**
 * ============================================================================
 * FILES SCHEMAS  —  upload purposes, validation and image MIME detection
 * ============================================================================
 *
 * USED BY
 *   files.routes.ts     multer fileFilter + `uploadParamsSchema.parse(req.body)`
 *   visitor.routes.ts   public visitor uploads reuse resolveImageMimeType + size limit
 *
 * Every uploaded file is tagged with a `purpose`, which decides
 *   - which module must be enabled to upload / download it (files.routes.ts PURPOSE_MODULE)
 *   - the storage folder: uploads/<orgId>/<purpose>/  or  paymentRecovery/<orgId>/<purpose> on Cloudinary
 * ============================================================================
 */
import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";

/** Allowed `purpose` values for an upload. Example form field: purpose=visit_evidence */
export const FILE_PURPOSES = [
  "invoice_document",
  "acknowledgement_evidence",
  "payment_support",
  "visit_evidence",
  "commitment_evidence",
  "attendance_photo",
  "attendance_correction",
  "visitor_registration",
  "job_work_document",
] as const;

/** Multipart text fields of POST /api/v1/files/upload. Example: { purpose: "payment_support" } */
export const uploadParamsSchema = z.object({
  purpose: z.enum(FILE_PURPOSES),
});

/** Query schema for a paginated file list. Example: ?page=1&limit=20&purpose=invoice_document */
export const fileQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  purpose: z.enum(FILE_PURPOSES).optional(),
});

/** Route param `:id` must be a UUID. */
export const fileIdParamSchema = z.object({
  id: objectIdSchema,
});

/** File extension -> MIME type, used only when the browser sent a blank/generic type. */
const IMAGE_EXTENSION_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  tif: "image/tiff",
  tiff: "image/tiff",
};

/** MIME types that tell us nothing, so we fall back to the extension. */
const GENERIC_MIME_TYPES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/unknown",
]);

/** "image/PNG" -> true, "application/pdf" -> false */
export const isAllowedImageMimeType = (mimeType: string) =>
  mimeType.toLowerCase().startsWith("image/");

/**
 * Returns the image MIME type for an upload, or null when it is not an image.
 * Camera captures on some mobile browsers arrive with a blank or generic MIME type,
 * so the file extension is used as a fallback in that case only.
 *
 * Examples:
 *   ("image/PNG", "a.png")                    -> "image/png"
 *   ("application/octet-stream", "IMG_1.HEIC") -> "image/heic"
 *   ("", "photo.jpg")                         -> "image/jpeg"
 *   ("application/pdf", "invoice.pdf")        -> null   (rejected)
 *   ("application/octet-stream", "data.bin")  -> null
 */
export function resolveImageMimeType(
  mimeType: string | undefined,
  originalName: string | undefined,
): string | null {
  const normalized = (mimeType ?? "").toLowerCase().trim();
  if (normalized.startsWith("image/")) return normalized;
  if (!GENERIC_MIME_TYPES.has(normalized)) return null;
  const extension = (originalName ?? "").toLowerCase().split(".").pop() ?? "";
  return IMAGE_EXTENSION_MIME[extension] ?? null;
}

/** Upload size cap enforced by multer; larger files get 413. */
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
