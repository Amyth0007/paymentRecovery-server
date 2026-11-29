import { Router } from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, isNotNull } from "drizzle-orm";
import { db } from "../../database/connection.js";
import {
  fileAssets,
  organizations,
  users,
  visitorForms,
  visitorFormVersions,
  visitorPasses,
  visitorRegistrations,
  visitorUploads,
  type VisitorFormField,
} from "../../database/schema.js";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import {
  createRequireAuth,
  requirePasswordChanged,
  requireTenant,
  requireRole,
  requireActionPermission,
  requireAnyActionPermission,
} from "../../common/middleware/auth-guards.js";
import {
  assertModuleEnabled,
  requireEnabledModule,
} from "../../common/middleware/module-guards.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { AppError } from "../../common/errors/app-error.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { MAX_FILE_SIZE_BYTES, resolveImageMimeType } from "../files/files.schemas.js";
import { savePublicVisitorUpload } from "../files/files.service.js";
import { isUuid } from "../../common/utils/db.js";

function validate(fields: VisitorFormField[], values: Record<string, unknown>) {
  const errors: string[] = [];
  const enabled = fields.filter((f) => f.enabled).sort((a, b) => a.order - b.order);
  values = { ...values };
  for (const f of enabled)
    if (values[f.key] === undefined && f.defaultValue !== undefined) values[f.key] = f.defaultValue;
  const visible = (f: VisitorFormField) =>
    !f.visibility ||
    (values[f.visibility.key] === f.visibility.value) === (f.visibility.operator === "equals");
  for (const f of enabled) {
    if (!visible(f)) continue;
    const v = values[f.key];
    const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (f.required) errors.push(`${f.label} is required`);
      continue;
    }
    if (f.type === "email" && (typeof v !== "string" || !/^\S+@\S+\.\S+$/.test(v)))
      errors.push(`${f.label} must be a valid email`);
    if (f.type === "number" && (typeof v !== "number" || !Number.isFinite(v)))
      errors.push(`${f.label} must be a number`);
    if (
      ["text", "textarea", "email", "mobile", "date", "time", "datetime", "file"].includes(
        f.type,
      ) &&
      typeof v !== "string"
    )
      errors.push(`${f.label} must be text`);
    if (f.type === "date" && typeof v === "string" && v && !/^\d{4}-\d{2}-\d{2}$/.test(v))
      errors.push(`${f.label} must be a date`);
    if (f.type === "time" && typeof v === "string" && v && !/^\d{2}:\d{2}$/.test(v))
      errors.push(`${f.label} must be a time`);
    if (f.type === "mobile" && (typeof v !== "string" || !/^\+?[0-9 ()-]{7,20}$/.test(v)))
      errors.push(`${f.label} must be a valid mobile number`);
    if (typeof v === "string" && f.minLength != null && v.length < f.minLength)
      errors.push(`${f.label} must be at least ${f.minLength} characters`);
    if (typeof v === "string" && f.maxLength != null && v.length > f.maxLength)
      errors.push(`${f.label} must be at most ${f.maxLength} characters`);
    const rules = f.validation ?? {};
    if (typeof v === "string" && typeof rules.pattern === "string" && rules.pattern) {
      try {
        if (!new RegExp(rules.pattern).test(v)) errors.push(`${f.label} has an invalid format`);
      } catch {
        errors.push(`${f.label} has an invalid configured validation rule`);
      }
    }
    if (typeof v === "number" && typeof rules.min === "number" && v < rules.min)
      errors.push(`${f.label} must be at least ${rules.min}`);
    if (typeof v === "number" && typeof rules.max === "number" && v > rules.max)
      errors.push(`${f.label} must be at most ${rules.max}`);
    if (
      ["dropdown", "radio"].includes(f.type) &&
      f.options?.length &&
      !f.options.includes(String(v))
    )
      errors.push(`${f.label} has an invalid selection`);
    if (
      f.type === "multiselect" &&
      (!Array.isArray(v) || v.some((x) => !f.options?.includes(String(x))))
    )
      errors.push(`${f.label} has an invalid selection`);
    if (f.type === "checkbox" && typeof v !== "boolean")
      errors.push(`${f.label} must be checked or unchecked`);
  }
  if (errors.length) throw new AppError("VALIDATION_ERROR", errors.join("; "), 400, { errors });
  return Object.fromEntries(enabled.filter(visible).map((f) => [f.key, values[f.key] ?? ""]));
}
function normalizeFields(input: unknown): VisitorFormField[] {
  if (!Array.isArray(input)) throw new AppError("VALIDATION_ERROR", "Fields must be an array", 400);
  const keys = new Set<string>();
  return input.map((raw: any, index) => {
    const key = String(raw.key ?? "").trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) || keys.has(key))
      throw new AppError("VALIDATION_ERROR", "Each field needs a unique valid internal key", 400);
    keys.add(key);
    return {
      ...raw,
      key,
      label: String(raw.label ?? key),
      type: String(raw.type ?? "text"),
      required: Boolean(raw.required),
      enabled: raw.enabled !== false,
      order: Number(raw.order ?? index),
      options: Array.isArray(raw.options) ? raw.options.map(String) : [],
    };
  });
}
const publicUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    const imageMimeType = resolveImageMimeType(file.mimetype, file.originalname);
    if (imageMimeType) file.mimetype = imageMimeType;
    return imageMimeType || file.mimetype === "application/pdf"
      ? cb(null, true)
      : cb(new AppError("VALIDATION_ERROR", "Only image and PDF files are accepted", 400));
  },
});
export function createVisitorRouter(config: AuthConfig) {
  const router = Router();
  const auth = createRequireAuth(config);
  router.get(
    "/public/organization/:publicCode/current",
    asyncHandler(async (req, res) => {
      const publicCode = String(req.params.publicCode);
      if (!/^Org[0-9]+$/i.test(publicCode))
        throw new AppError("NOT_FOUND", "Visitor registration page not found", 404);
      const normalizedPublicCode = publicCode.replace(/^org/i, "Org");
      const [organization] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.publicCode, normalizedPublicCode))
        .limit(1);
      if (!organization || organization.status !== "active")
        throw new AppError("NOT_FOUND", "Visitor registration page not found", 404);
      const published = await db
        .select()
        .from(visitorForms)
        .where(
          and(
            eq(visitorForms.organizationId, organization.id),
            eq(visitorForms.status, "published"),
          ),
        )
        .orderBy(desc(visitorForms.updatedAt))
        .limit(2);
      if (!published.length)
        throw new AppError("NOT_FOUND", "This organization has no published visitor form", 404);
      if (published.length > 1)
        throw new AppError(
          "CONFLICT",
          "This organization has multiple published visitor forms. Keep only one published form.",
          409,
        );
      const form = published[0];
      await assertModuleEnabled(form.organizationId, "visitors");
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(
          and(
            eq(visitorFormVersions.formId, form.id),
            eq(visitorFormVersions.version, form.version),
          ),
        )
        .limit(1);
      if (!version)
        throw new AppError("CONFLICT", "Current visitor form version is unavailable", 409);
      let [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(
            eq(visitorPasses.formId, form.id),
            eq(visitorPasses.versionId, version.id),
            eq(visitorPasses.status, "active"),
          ),
        )
        .limit(1);
      if (!pass) {
        [pass] = await db
          .insert(visitorPasses)
          .values({
            organizationId: form.organizationId,
            formId: form.id,
            formVersion: version.version,
            versionId: version.id,
            code: randomUUID().replaceAll("-", "").slice(0, 16),
            label: form.name,
            createdBy: form.createdBy,
          })
          .returning();
      }
      sendSuccess(res, {
        pass: { code: pass.code, label: pass.label },
        form: {
          id: form.id,
          name: version.name,
          version: version.version,
          fields: version.fields.filter((f) => f.enabled).sort((a, b) => a.order - b.order),
        },
      });
    }),
  );
  router.get(
    "/public/:code",
    asyncHandler(async (req, res) => {
      const [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(eq(visitorPasses.code, String(req.params.code)), eq(visitorPasses.status, "active")),
        )
        .limit(1);
      if (!pass) throw new AppError("NOT_FOUND", "Registration pass not found", 404);
      await assertModuleEnabled(pass.organizationId, "visitors");
      const [form] = await db
        .select()
        .from(visitorForms)
        .where(eq(visitorForms.id, pass.formId))
        .limit(1);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(eq(visitorFormVersions.id, pass.versionId))
        .limit(1);
      if (!form || !version)
        throw new AppError("NOT_FOUND", "Registration form is not available", 404);
      sendSuccess(res, {
        pass: { code: pass.code, label: pass.label },
        form: {
          id: form.id,
          name: version.name,
          version: version.version,
          fields: version.fields.filter((f) => f.enabled).sort((a, b) => a.order - b.order),
        },
      });
    }),
  );
  router.post(
    "/public/:code/uploads",
    publicUpload.single("file"),
    asyncHandler(async (req, res) => {
      const [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(eq(visitorPasses.code, String(req.params.code)), eq(visitorPasses.status, "active")),
        )
        .limit(1);
      if (!pass) throw new AppError("NOT_FOUND", "Registration pass not found", 404);
      await assertModuleEnabled(pass.organizationId, "visitors");
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(eq(visitorFormVersions.id, pass.versionId))
        .limit(1);
      if (!version) throw new AppError("NOT_FOUND", "Form version not found", 404);
      const field = version.fields.find(
        (f) => f.key === String(req.body?.fieldKey) && f.enabled && f.type === "file",
      );
      if (!field)
        throw new AppError("VALIDATION_ERROR", "Upload field is not part of this form", 400);
      if (!req.file) throw new AppError("VALIDATION_ERROR", "A file is required", 400);
      const asset = await savePublicVisitorUpload(pass.organizationId, req.file);
      await db.insert(visitorUploads).values({
        organizationId: pass.organizationId,
        passId: pass.id,
        fieldKey: field.key,
        fileAssetId: asset.id,
      });
      sendSuccess(res, asset, undefined, 201);
    }),
  );
  router.post(
    "/public/:code/registrations",
    asyncHandler(async (req, res) => {
      const [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(eq(visitorPasses.code, String(req.params.code)), eq(visitorPasses.status, "active")),
        )
        .limit(1);
      if (!pass) throw new AppError("NOT_FOUND", "Registration pass not found", 404);
      await assertModuleEnabled(pass.organizationId, "visitors");
      const [form] = await db
        .select()
        .from(visitorForms)
        .where(eq(visitorForms.id, pass.formId))
        .limit(1);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(eq(visitorFormVersions.id, pass.versionId))
        .limit(1);
      if (!form || !version)
        throw new AppError("CONFLICT", "This pass points to an unavailable form version", 409);
      const values = validate(version.fields, req.body?.values ?? {});
      for (const field of version.fields.filter(
        (f) => f.enabled && f.type === "file" && values[f.key],
      )) {
        const assetId = String(values[field.key]);
        if (!isUuid(assetId))
          throw new AppError("VALIDATION_ERROR", `${field.label} must be uploaded`, 400);
        const [upload] = await db
          .select()
          .from(visitorUploads)
          .where(
            and(
              eq(visitorUploads.passId, pass.id),
              eq(visitorUploads.fieldKey, field.key),
              eq(visitorUploads.fileAssetId, assetId),
            ),
          )
          .limit(1);
        if (!upload)
          throw new AppError("VALIDATION_ERROR", `${field.label} upload is invalid`, 400);
      }
      const [saved] = await db
        .insert(visitorRegistrations)
        .values({
          organizationId: pass.organizationId,
          passId: pass.id,
          formId: form.id,
          formVersion: version.version,
          formSnapshot: version.fields,
          values,
          visitorCode: randomUUID().replaceAll("-", ""),
          channel: String(req.body?.channel ?? "public"),
        })
        .returning({ id: visitorRegistrations.id, visitorCode: visitorRegistrations.visitorCode });
      sendSuccess(res, { id: saved.id, visitorCode: saved.visitorCode }, undefined, 201);
    }),
  );
  router.use(auth, requirePasswordChanged, requireTenant, requireEnabledModule("visitors"));
  router.get(
    "/passes/:code",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.register"),
    asyncHandler(async (req, res) => {
      const [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(
            eq(visitorPasses.code, String(req.params.code)),
            eq(visitorPasses.organizationId, req.auth!.organizationId!),
            eq(visitorPasses.status, "active"),
          ),
        )
        .limit(1);
      if (!pass) throw new AppError("NOT_FOUND", "Active registration pass not found", 404);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(eq(visitorFormVersions.id, pass.versionId))
        .limit(1);
      if (!version) throw new AppError("NOT_FOUND", "Pass form version not found", 404);
      sendSuccess(res, {
        pass: {
          id: pass.id,
          code: pass.code,
          label: pass.label,
          formId: pass.formId,
          version: version.version,
        },
        form: {
          id: pass.formId,
          name: version.name,
          version: version.version,
          fields: version.fields,
        },
      });
    }),
  );
  router.post(
    "/passes/:code/registrations",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.register"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const [pass] = await db
        .select()
        .from(visitorPasses)
        .where(
          and(
            eq(visitorPasses.code, String(req.params.code)),
            eq(visitorPasses.organizationId, org),
            eq(visitorPasses.status, "active"),
          ),
        )
        .limit(1);
      if (!pass) throw new AppError("NOT_FOUND", "Active registration pass not found", 404);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(eq(visitorFormVersions.id, pass.versionId))
        .limit(1);
      if (!version) throw new AppError("NOT_FOUND", "Pass form version not found", 404);
      const values = validate(version.fields, req.body?.values ?? {});
      for (const field of version.fields.filter(
        (f) => f.enabled && f.type === "file" && values[f.key],
      )) {
        const assetId = String(values[field.key]);
        if (!isUuid(assetId))
          throw new AppError("VALIDATION_ERROR", `${field.label} must be uploaded`, 400);
        const [asset] = await db
          .select()
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, assetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!asset) throw new AppError("VALIDATION_ERROR", `${field.label} upload is invalid`, 400);
      }
      const photoAssetId = req.body?.photoAssetId ? String(req.body.photoAssetId) : null;
      if (photoAssetId) {
        if (!isUuid(photoAssetId))
          throw new AppError("VALIDATION_ERROR", "Visitor photo is invalid", 400);
        const [photo] = await db
          .select()
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, photoAssetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!photo) throw new AppError("VALIDATION_ERROR", "Visitor photo upload is invalid", 400);
      }
      const [saved] = await db
        .insert(visitorRegistrations)
        .values({
          organizationId: org,
          passId: pass.id,
          formId: pass.formId,
          formVersion: version.version,
          formSnapshot: version.fields,
          values,
          visitorCode: randomUUID().replaceAll("-", ""),
          photoAssetId,
          channel: req.auth!.role === "guard" ? "guard" : "admin",
        })
        .returning({ id: visitorRegistrations.id, visitorCode: visitorRegistrations.visitorCode });
      sendSuccess(res, { id: saved.id, visitorCode: saved.visitorCode }, undefined, 201);
    }),
  );
  router.get(
    "/visitor-qr/:code",
    requireRole("org_admin", "sub_admin", "guard"),
    requireAnyActionPermission("visitors.check_in", "visitors.check_out"),
    asyncHandler(async (req, res) => {
      const [row] = await db
        .select()
        .from(visitorRegistrations)
        .where(
          and(
            eq(visitorRegistrations.visitorCode, String(req.params.code)),
            eq(visitorRegistrations.organizationId, req.auth!.organizationId!),
          ),
        )
        .limit(1);
      if (!row) throw new AppError("NOT_FOUND", "Visitor QR was not found", 404);
      sendSuccess(res, {
        id: row.id,
        visitorCode: row.visitorCode,
        values: row.values,
        formSnapshot: row.formSnapshot,
        formVersion: row.formVersion,
        createdAt: row.createdAt,
        photoAssetId: row.photoAssetId,
        checkedInPhotoAssetId: row.checkedInPhotoAssetId,
        checkedOutPhotoAssetId: row.checkedOutPhotoAssetId,
        checkedInAt: row.checkedInAt,
        checkedOutAt: row.checkedOutAt,
      });
    }),
  );
  router.post(
    "/visitor-qr/:code/check-in",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.check_in"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const patch: { checkedInAt: Date; checkedInBy: string; checkedInPhotoAssetId?: string } = {
        checkedInAt: new Date(),
        checkedInBy: req.auth!.userId,
      };
      const photoAssetId = req.body?.photoAssetId ? String(req.body.photoAssetId) : null;
      if (photoAssetId) {
        if (!isUuid(photoAssetId))
          throw new AppError("VALIDATION_ERROR", "Visitor photo is invalid", 400);
        const [photo] = await db
          .select({ id: fileAssets.id })
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, photoAssetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!photo) throw new AppError("VALIDATION_ERROR", "Visitor photo upload is invalid", 400);
        patch.checkedInPhotoAssetId = photo.id;
      }
      const [row] = await db
        .update(visitorRegistrations)
        .set(patch)
        .where(
          and(
            eq(visitorRegistrations.visitorCode, String(req.params.code)),
            eq(visitorRegistrations.organizationId, org),
            isNull(visitorRegistrations.checkedInAt),
          ),
        )
        .returning({
          id: visitorRegistrations.id,
          visitorCode: visitorRegistrations.visitorCode,
          checkedInAt: visitorRegistrations.checkedInAt,
          checkedInBy: visitorRegistrations.checkedInBy,
          checkedOutAt: visitorRegistrations.checkedOutAt,
          checkedInPhotoAssetId: visitorRegistrations.checkedInPhotoAssetId,
          photoAssetId: visitorRegistrations.photoAssetId,
        });
      if (!row) {
        const [existing] = await db
          .select({ id: visitorRegistrations.id })
          .from(visitorRegistrations)
          .where(
            and(
              eq(visitorRegistrations.visitorCode, String(req.params.code)),
              eq(visitorRegistrations.organizationId, org),
            ),
          )
          .limit(1);
        if (!existing) throw new AppError("NOT_FOUND", "Visitor QR was not found", 404);
        throw new AppError("CONFLICT", "This visitor has already checked in", 409);
      }
      sendSuccess(res, row);
    }),
  );
  router.post(
    "/visitor-qr/:code/check-out",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.check_out"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const patch: { checkedOutAt: Date; checkedOutBy: string; checkedOutPhotoAssetId?: string } = {
        checkedOutAt: new Date(),
        checkedOutBy: req.auth!.userId,
      };
      const photoAssetId = req.body?.photoAssetId ? String(req.body.photoAssetId) : null;
      if (photoAssetId) {
        if (!isUuid(photoAssetId))
          throw new AppError("VALIDATION_ERROR", "Visitor photo is invalid", 400);
        const [photo] = await db
          .select({ id: fileAssets.id })
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, photoAssetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!photo) throw new AppError("VALIDATION_ERROR", "Visitor photo upload is invalid", 400);
        patch.checkedOutPhotoAssetId = photo.id;
      }
      const [row] = await db
        .update(visitorRegistrations)
        .set(patch)
        .where(
          and(
            eq(visitorRegistrations.visitorCode, String(req.params.code)),
            eq(visitorRegistrations.organizationId, org),
            isNotNull(visitorRegistrations.checkedInAt),
            isNull(visitorRegistrations.checkedOutAt),
          ),
        )
        .returning({
          id: visitorRegistrations.id,
          visitorCode: visitorRegistrations.visitorCode,
          checkedInAt: visitorRegistrations.checkedInAt,
          checkedInBy: visitorRegistrations.checkedInBy,
          checkedOutAt: visitorRegistrations.checkedOutAt,
          checkedOutBy: visitorRegistrations.checkedOutBy,
          checkedOutPhotoAssetId: visitorRegistrations.checkedOutPhotoAssetId,
        });
      if (!row) {
        const [existing] = await db
          .select({
            checkedInAt: visitorRegistrations.checkedInAt,
            checkedOutAt: visitorRegistrations.checkedOutAt,
          })
          .from(visitorRegistrations)
          .where(
            and(
              eq(visitorRegistrations.visitorCode, String(req.params.code)),
              eq(visitorRegistrations.organizationId, org),
            ),
          )
          .limit(1);
        if (!existing) throw new AppError("NOT_FOUND", "Visitor QR was not found", 404);
        if (!existing.checkedInAt)
          throw new AppError("CONFLICT", "Visitor must check in before checking out", 409);
        throw new AppError("CONFLICT", "This visitor has already checked out", 409);
      }
      sendSuccess(res, row);
    }),
  );
  router.get(
    "/published-forms",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.register"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await db
          .select({
            id: visitorForms.id,
            name: visitorForms.name,
            version: visitorForms.version,
            fields: visitorForms.fields,
          })
          .from(visitorForms)
          .where(
            and(
              eq(visitorForms.organizationId, req.auth!.organizationId!),
              eq(visitorForms.status, "published"),
            ),
          )
          .orderBy(desc(visitorForms.updatedAt)),
      ),
    ),
  );
  router.get(
    "/forms",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("visitors.manage_forms"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await db
          .select()
          .from(visitorForms)
          .where(eq(visitorForms.organizationId, req.auth!.organizationId!))
          .orderBy(desc(visitorForms.updatedAt)),
      ),
    ),
  );
  router.post(
    "/forms",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("visitors.manage_forms"),
    asyncHandler(async (req, res) => {
      const fields = normalizeFields(req.body?.fields);
      const [form] = await db
        .insert(visitorForms)
        .values({
          organizationId: req.auth!.organizationId!,
          name: String(req.body?.name ?? "Untitled form"),
          description: String(req.body?.description ?? ""),
          fields,
          createdBy: req.auth!.userId,
        })
        .returning();
      await db
        .insert(visitorFormVersions)
        .values({ formId: form.id, version: 1, name: form.name, fields });
      sendSuccess(res, form, undefined, 201);
    }),
  );
  router.put(
    "/forms/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("visitors.manage_forms"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const [old] = await db
        .select()
        .from(visitorForms)
        .where(
          and(eq(visitorForms.id, String(req.params.id)), eq(visitorForms.organizationId, org)),
        )
        .limit(1);
      if (!old) throw new AppError("NOT_FOUND", "Form not found", 404);
      const nextStatus = req.body?.status ?? old.status;
      if (nextStatus === "published") {
        const [other] = await db
          .select({ id: visitorForms.id })
          .from(visitorForms)
          .where(and(eq(visitorForms.organizationId, org), eq(visitorForms.status, "published")))
          .limit(1);
        if (other && other.id !== old.id)
          throw new AppError(
            "CONFLICT",
            "Only one visitor form can be published for this organization at a time. Archive or unpublish the current form first.",
            409,
          );
      }
      const fields = normalizeFields(req.body?.fields);
      const [form] = await db
        .update(visitorForms)
        .set({
          name: String(req.body?.name ?? old.name),
          description: String(req.body?.description ?? old.description),
          fields,
          status: nextStatus,
          version: old.version + 1,
        })
        .where(eq(visitorForms.id, old.id))
        .returning();
      await db
        .insert(visitorFormVersions)
        .values({ formId: form.id, version: form.version, name: form.name, fields });
      sendSuccess(res, form);
    }),
  );
  router.post(
    "/forms/:id/passes",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("visitors.manage_forms"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const [form] = await db
        .select()
        .from(visitorForms)
        .where(
          and(eq(visitorForms.id, String(req.params.id)), eq(visitorForms.organizationId, org)),
        )
        .limit(1);
      if (!form) throw new AppError("NOT_FOUND", "Form not found", 404);
      if (form.status !== "published")
        throw new AppError("CONFLICT", "Publish the form before creating a registration pass", 409);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(
          and(
            eq(visitorFormVersions.formId, form.id),
            eq(visitorFormVersions.version, form.version),
          ),
        )
        .limit(1);
      if (!version) throw new AppError("CONFLICT", "Save a version before creating a pass", 409);
      const [pass] = await db
        .insert(visitorPasses)
        .values({
          organizationId: org,
          formId: form.id,
          formVersion: version.version,
          versionId: version.id,
          code: randomUUID().replaceAll("-", "").slice(0, 16),
          label: String(req.body?.label ?? form.name),
          createdBy: req.auth!.userId,
        })
        .returning();
      sendSuccess(res, pass, undefined, 201);
    }),
  );
  router.post(
    "/registrations",
    requireRole("org_admin", "sub_admin", "guard"),
    requireActionPermission("visitors.register"),
    asyncHandler(async (req, res) => {
      const org = req.auth!.organizationId!;
      const [form] = await db
        .select()
        .from(visitorForms)
        .where(
          and(
            eq(visitorForms.id, String(req.body?.formId ?? "")),
            eq(visitorForms.organizationId, org),
            eq(visitorForms.status, "published"),
          ),
        )
        .limit(1);
      if (!form) throw new AppError("NOT_FOUND", "Published form not found", 404);
      const [version] = await db
        .select()
        .from(visitorFormVersions)
        .where(
          and(
            eq(visitorFormVersions.formId, form.id),
            eq(visitorFormVersions.version, form.version),
          ),
        )
        .limit(1);
      if (!version) throw new AppError("CONFLICT", "Current form version is unavailable", 409);
      const values = validate(version.fields, req.body?.values ?? {});
      const photoAssetId = req.body?.photoAssetId ? String(req.body.photoAssetId) : null;
      if (photoAssetId) {
        if (!isUuid(photoAssetId))
          throw new AppError("VALIDATION_ERROR", "Visitor photo is invalid", 400);
        const [photo] = await db
          .select()
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, photoAssetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!photo) throw new AppError("VALIDATION_ERROR", "Visitor photo upload is invalid", 400);
      }
      for (const field of version.fields.filter(
        (f) => f.enabled && f.type === "file" && values[f.key],
      )) {
        const assetId = String(values[field.key]);
        if (!isUuid(assetId))
          throw new AppError("VALIDATION_ERROR", `${field.label} must be uploaded`, 400);
        const [asset] = await db
          .select()
          .from(fileAssets)
          .where(
            and(
              eq(fileAssets.id, assetId),
              eq(fileAssets.organizationId, org),
              eq(fileAssets.purpose, "visitor_registration"),
            ),
          )
          .limit(1);
        if (!asset) throw new AppError("VALIDATION_ERROR", `${field.label} upload is invalid`, 400);
      }
      const [saved] = await db
        .insert(visitorRegistrations)
        .values({
          organizationId: org,
          formId: form.id,
          formVersion: version.version,
          formSnapshot: version.fields,
          values,
          visitorCode: randomUUID().replaceAll("-", ""),
          photoAssetId,
          channel: req.auth!.role === "guard" ? "guard" : String(req.body?.channel ?? "admin"),
        })
        .returning({ id: visitorRegistrations.id, visitorCode: visitorRegistrations.visitorCode });
      sendSuccess(res, { id: saved.id, visitorCode: saved.visitorCode }, undefined, 201);
    }),
  );
  router.get(
    "/registrations",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("visitors.view"),
    asyncHandler(async (req, res) => {
      const rows = await db
        .select()
        .from(visitorRegistrations)
        .where(eq(visitorRegistrations.organizationId, req.auth!.organizationId!))
        .orderBy(desc(visitorRegistrations.createdAt));
      const actorIds = [
        ...new Set(
          rows
            .flatMap((row) => [row.checkedInBy, row.checkedOutBy])
            .filter((id): id is string => !!id),
        ),
      ];
      const actors = actorIds.length
        ? await db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(inArray(users.id, actorIds))
        : [];
      const names = new Map(actors.map((actor) => [actor.id, actor.name]));
      sendSuccess(
        res,
        rows.map((row) => ({
          ...row,
          checkedInByName: row.checkedInBy ? (names.get(row.checkedInBy) ?? null) : null,
          checkedOutByName: row.checkedOutBy ? (names.get(row.checkedOutBy) ?? null) : null,
        })),
      );
    }),
  );
  return router;
}
