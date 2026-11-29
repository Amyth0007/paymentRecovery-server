/**
 * ============================================================================
 * GMAIL SERVICE  —  Google OAuth, encrypted token storage and sending email
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts -> gmail.routes.ts -> gmail.service.ts (this file)
 *     ├─► PostgreSQL  gmail_oauth_states   short-lived (10 min) CSRF "state" hashes
 *     │               gmail_connections    one row per org: Gmail address + ENCRYPTED refresh token
 *     │               gmail_emails         history of every send attempt (sent / failed)
 *     └─► Google      accounts.google.com (consent), oauth2.googleapis.com (tokens),
 *                     openidconnect userinfo, gmail.googleapis.com (send)
 *
 * CONNECT (OAuth "authorization code" flow)
 *   1. beginGmailAuthorization
 *        state = 32 random bytes (base64url)  e.g. "Xy9kQ…"
 *        store sha256(state) + org + user, expires in 10 min (only the HASH is stored,
 *        so a DB leak cannot be used to forge a callback)
 *        return Google consent URL (scope: openid email gmail.send, offline, prompt=consent)
 *   2. completeGmailAuthorization(code, state)   (from the public callback)
 *        delete-and-return the matching unexpired state row (single use)
 *        re-check the starting admin is still an active org_admin, org is accessible,
 *          and the "gmail" module is still enabled
 *        POST code -> Google token endpoint -> { access_token, refresh_token, scope }
 *        require the gmail.send scope, GET userinfo -> verified email
 *        encrypt refresh_token (AES-256-GCM) and UPSERT gmail_connections
 *
 * TOKEN ENCRYPTION
 *   key   = GMAIL_TOKEN_ENCRYPTION_KEY (64 hex chars = 32 bytes)
 *   value = base64url(iv) "." base64url(authTag) "." base64url(ciphertext)
 *           e.g. "q0b1…" + "." + "Zt8x…" + "." + "k3Jd…"
 *   GCM's auth tag means a tampered value fails to decrypt (-> GMAIL_TOKEN_INVALID).
 *
 * SEND (sendGmail)
 *   validate customer / invoice -> load invoice PDF/image attachment (Cloudinary or disk)
 *   -> INSERT gmail_emails row as "failed: Sending is in progress"
 *   -> refresh token -> access token -> build MIME -> Gmail API send
 *   -> mark row "sent" (or store the failure reason and rethrow)
 * ============================================================================
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { loadEnv } from "../../config/env.js";
import { and, eq, gt, inArray, lte } from "drizzle-orm";
import { isUuid } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import {
  customers,
  fileAssets,
  gmailConnections,
  gmailEmails,
  gmailOAuthStates,
  invoices,
  users,
} from "../../database/schema.js";
import { assertTenantAccessible } from "../organizations/organization.service.js";
import { assertModuleEnabled } from "../../common/middleware/module-guards.js";

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
/** Local-disk upload folder (same as files.service.ts), used when Cloudinary is not configured. */
const UPLOAD_ROOT = path.resolve(process.cwd(), "uploads");

/**
 * Reads the Google + encryption settings from env, or throws
 * 503 GMAIL_NOT_CONFIGURED if any is missing.
 * Example result: { clientId: "123.apps.googleusercontent.com", clientSecret: "…",
 *   redirectUri: "https://api.example.com/api/v1/gmail/oauth/callback",
 *   encryptionKey: <Buffer 32 bytes>, clientOrigin: "http://localhost:5173" }
 */
function settings() {
  const env = loadEnv();
  if (
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.GOOGLE_REDIRECT_URI ||
    !env.GMAIL_TOKEN_ENCRYPTION_KEY
  ) {
    throw new AppError(
      "GMAIL_NOT_CONFIGURED",
      "Gmail integration is not configured on the server",
      503,
    );
  }
  return {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: env.GOOGLE_REDIRECT_URI,
    encryptionKey: Buffer.from(env.GMAIL_TOKEN_ENCRYPTION_KEY, "hex"),
    clientOrigin: env.CLIENT_ORIGIN || "http://localhost:5173",
  };
}

/**
 * AES-256-GCM encrypt. A fresh 12-byte IV per call, so encrypting the same
 * token twice gives different output.
 * Example: encryptToken("1//0gRefresh…", key) -> "3q2-7w.kL9…Zg.Hc8…"
 */
function encryptToken(token: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

/**
 * Reverse of encryptToken. Throws 503 GMAIL_TOKEN_INVALID if the format is wrong
 * or the auth tag does not match (wrong key or tampered data).
 */
function decryptToken(token: string, key: Buffer): string {
  const [ivPart, tagPart, ciphertextPart] = token.split(".");
  if (!ivPart || !tagPart || !ciphertextPart)
    throw new AppError("GMAIL_TOKEN_INVALID", "Stored Gmail authorization is invalid", 503);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
    decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextPart, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new AppError(
      "GMAIL_TOKEN_INVALID",
      "Stored Gmail authorization cannot be decrypted",
      503,
    );
  }
}

/** sha256 hex of the OAuth state; this is what gmail_oauth_states stores. */
function stateDigest(state: string) {
  return createHash("sha256").update(state).digest("hex");
}

/**
 * Pulls a human-readable message out of the different error shapes Google returns.
 * Checked in order: error_description, message, error (string), error.message,
 * error.errors[0].message, error.status, then a generic fallback.
 *
 * Examples:
 *   { error: "invalid_grant", error_description: "Bad Request" }, 400 -> "Bad Request"
 *   { error: { code: 403, message: "Insufficient Permission" } }, 403 -> "Insufficient Permission"
 *   null, 500                                                       -> "Google returned HTTP 500"
 */
export function googleErrorMessage(payload: unknown, httpStatus: number): string {
  if (payload && typeof payload === "object") {
    const root = payload as Record<string, unknown>;
    if (typeof root.error_description === "string" && root.error_description.length > 0)
      return root.error_description;
    if (typeof root.message === "string" && root.message.length > 0) return root.message;
    if (typeof root.error === "string" && root.error.length > 0) return root.error;
    if (root.error && typeof root.error === "object") {
      const providerError = root.error as Record<string, unknown>;
      if (typeof providerError.message === "string" && providerError.message.length > 0)
        return providerError.message;
      if (Array.isArray(providerError.errors)) {
        const first = providerError.errors.find(
          (item: unknown) =>
            item &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).message === "string",
        ) as Record<string, unknown> | undefined;
        if (first && typeof first.message === "string") return first.message;
      }
      if (typeof providerError.status === "string")
        return `Google API error: ${providerError.status}`;
    }
  }
  return `Google returned HTTP ${httpStatus}`;
}

/**
 * fetch + JSON parse for Google APIs. Non-2xx -> 502 GMAIL_PROVIDER_ERROR with
 * Google's message and `{ providerStatus }` in details.
 */
async function googleJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = googleErrorMessage(data, response.status);
    throw new AppError("GMAIL_PROVIDER_ERROR", reason, 502, { providerStatus: response.status });
  }
  return data as T;
}

/**
 * Connection status for the Settings screen (GET /api/v1/gmail/connection).
 * No secrets are returned, only the address and timestamps.
 *
 * Example (connected):
 *   { connected: true, status: "connected", email: "billing@acme.test",
 *     connectedAt: 2026-11-01T…, lastSuccessfulEmailAt: 2026-11-28T… }
 * Example (never connected):
 *   { connected: false, status: "disconnected", email: null, connectedAt: null,
 *     lastSuccessfulEmailAt: null }
 */
export async function gmailConnectionStatus(organizationId: string) {
  const [connection] = isUuid(organizationId)
    ? await db
        .select({
          email: gmailConnections.email,
          status: gmailConnections.status,
          connectedAt: gmailConnections.connectedAt,
          lastSuccessfulEmailAt: gmailConnections.lastSuccessfulEmailAt,
        })
        .from(gmailConnections)
        .where(eq(gmailConnections.organizationId, organizationId))
        .limit(1)
    : [];
  return connection
    ? {
        connected: connection.status === "connected",
        status: connection.status,
        email: connection.email,
        connectedAt: connection.connectedAt,
        lastSuccessfulEmailAt: connection.lastSuccessfulEmailAt,
      }
    : {
        connected: false,
        status: "disconnected" as const,
        email: null,
        connectedAt: null,
        lastSuccessfulEmailAt: null,
      };
}

/**
 * Step 1 of CONNECT (POST /api/v1/gmail/oauth/start).
 *
 * STEPS
 *   1. Make a random state, e.g. "Xy9kQ…" (43 chars).
 *   2. Purge expired state rows, then store sha256(state) for this org + user, valid 10 min.
 *   3. Return Google's consent URL carrying the raw state.
 *
 * Example output:
 *   "https://accounts.google.com/o/oauth2/v2/auth?client_id=123.apps…&redirect_uri=…
 *    &response_type=code&scope=openid+email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.send
 *    &access_type=offline&prompt=consent&state=Xy9kQ…"
 */
export async function beginGmailAuthorization(actor: AuthContext) {
  const config = settings();
  const state = randomBytes(32).toString("base64url");
  // Replaces Mongo's TTL index: drop expired states opportunistically.
  await db.delete(gmailOAuthStates).where(lte(gmailOAuthStates.expiresAt, new Date()));
  await db.insert(gmailOAuthStates).values({
    stateHash: stateDigest(state),
    organizationId: actor.organizationId!,
    userId: actor.userId,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  // access_type=offline + prompt=consent make Google return a refresh_token every time.
  const url = new URL(GOOGLE_AUTH);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: `openid email ${GMAIL_SEND_SCOPE}`,
    access_type: "offline",
    prompt: "consent",
    state,
  }).toString();
  return url.toString();
}

/**
 * Step 2 of CONNECT, called from the public GET /oauth/callback.
 *
 * STEPS
 *   1. DELETE ... RETURNING the unexpired state row matching sha256(state)
 *      (deleting makes the state single-use), and purge other expired rows.
 *      None found -> 400 INVALID_OAUTH_STATE.
 *   2. The user who started the flow must still be an active org_admin of that org
 *      (403 FORBIDDEN), the org must be accessible and the "gmail" module enabled.
 *   3. Exchange `code` for tokens at Google.
 *   4. If Google granted scopes WITHOUT gmail.send: flag the existing connection
 *      "reauthorization_required" and throw 403 GMAIL_SEND_SCOPE_MISSING.
 *   5. Fetch the Google account (sub + verified email).
 *   6. Require a refresh_token, encrypt it, and UPSERT gmail_connections
 *      (one row per organization; reconnecting overwrites it).
 *   7. Return the web app origin so the route can redirect there.
 *
 * Example: completeGmailAuthorization("4/0AbCd…", "Xy9kQ…") -> "http://localhost:5173"
 */
export async function completeGmailAuthorization(code: string, state: string) {
  const config = settings();
  const [stateRecord] = await db
    .delete(gmailOAuthStates)
    .where(
      and(
        eq(gmailOAuthStates.stateHash, stateDigest(state)),
        gt(gmailOAuthStates.expiresAt, new Date()),
      ),
    )
    .returning();
  await db.delete(gmailOAuthStates).where(lte(gmailOAuthStates.expiresAt, new Date()));
  if (!stateRecord)
    throw new AppError(
      "INVALID_OAUTH_STATE",
      "Gmail authorization expired or could not be verified",
      400,
    );
  const [actor] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, stateRecord.userId),
        eq(users.organizationId, stateRecord.organizationId),
        eq(users.role, "org_admin"),
        eq(users.status, "active"),
      ),
    )
    .limit(1);
  if (!actor)
    throw new AppError(
      "FORBIDDEN",
      "The administrator who started Gmail authorization is no longer active",
      403,
    );
  await assertTenantAccessible(stateRecord.organizationId);
  await assertModuleEnabled(stateRecord.organizationId, "gmail");
  const token = await googleJson<{ access_token?: string; refresh_token?: string; scope?: string }>(
    GOOGLE_TOKEN,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
      }),
    },
  );
  if (!token.access_token)
    throw new AppError("GMAIL_PROVIDER_ERROR", "Google did not return an access token", 502);
  if (token.scope && !token.scope.split(/\s+/).includes(GMAIL_SEND_SCOPE)) {
    await db
      .update(gmailConnections)
      .set({ status: "reauthorization_required" })
      .where(eq(gmailConnections.organizationId, stateRecord.organizationId));
    throw new AppError(
      "GMAIL_SEND_SCOPE_MISSING",
      "Google did not grant Gmail send permission. Disconnect Gmail, then reconnect and approve the send permission.",
      403,
    );
  }
  const account = await googleJson<{ sub: string; email: string; email_verified: boolean }>(
    "https://openidconnect.googleapis.com/v1/userinfo",
    {
      headers: { Authorization: `Bearer ${token.access_token}` },
    },
  );
  if (!account.sub || !account.email || !account.email_verified) {
    throw new AppError(
      "GMAIL_ACCOUNT_UNAVAILABLE",
      "Google did not return a verified email address",
      502,
    );
  }
  const refreshToken = token.refresh_token;
  if (!refreshToken)
    throw new AppError(
      "GMAIL_REFRESH_TOKEN_MISSING",
      "Google did not issue a fresh refresh token. Disconnect Gmail in Settings, then reconnect and approve the send permission.",
      400,
    );
  const connectionValues = {
    provider: "google" as const,
    connectedByUserId: stateRecord.userId,
    googleAccountId: account.sub,
    email: account.email.trim().toLowerCase(),
    encryptedRefreshToken: encryptToken(refreshToken, config.encryptionKey),
    status: "connected" as const,
    connectedAt: new Date(),
  };
  await db
    .insert(gmailConnections)
    .values({ organizationId: stateRecord.organizationId, ...connectionValues })
    .onConflictDoUpdate({ target: gmailConnections.organizationId, set: connectionValues });
  return config.clientOrigin;
}

/**
 * POST /api/v1/gmail/disconnect.
 * Asks Google to revoke the refresh token (errors ignored), then deletes the
 * gmail_connections row. Does nothing if the org has no connection.
 */
export async function disconnectGmail(organizationId: string) {
  const config = settings();
  const [connection] = isUuid(organizationId)
    ? await db
        .select({
          id: gmailConnections.id,
          encryptedRefreshToken: gmailConnections.encryptedRefreshToken,
        })
        .from(gmailConnections)
        .where(eq(gmailConnections.organizationId, organizationId))
        .limit(1)
    : [];
  if (connection) {
    try {
      await fetch(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(decryptToken(connection.encryptedRefreshToken, config.encryptionKey))}`,
        { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } },
      );
    } catch {
      /* Local disconnection still takes effect if Google's revocation endpoint is unavailable. */
    }
    await db.delete(gmailConnections).where(eq(gmailConnections.id, connection.id));
  }
}

/**
 * Decrypts the stored refresh token and trades it for a short-lived access token.
 * `invalid_grant` (user revoked access / token expired) -> mark the connection
 * "reauthorization_required" and throw 409 GMAIL_REAUTH_REQUIRED.
 * Example: -> "ya29.a0AfB…"
 */
async function accessToken(connection: { encryptedRefreshToken: string; organizationId: string }) {
  const config = settings();
  const refreshToken = decryptToken(connection.encryptedRefreshToken, config.encryptionKey);
  const result = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const payload = (await result.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!result.ok || !payload.access_token) {
    if (payload.error === "invalid_grant") {
      await db
        .update(gmailConnections)
        .set({ status: "reauthorization_required" })
        .where(eq(gmailConnections.organizationId, connection.organizationId));
      throw new AppError(
        "GMAIL_REAUTH_REQUIRED",
        "Gmail authorization has expired or was revoked. Reconnect Gmail in Settings.",
        409,
      );
    }
    throw new AppError(
      "GMAIL_PROVIDER_ERROR",
      payload.error_description || payload.error || `Google returned ${result.status}`,
      502,
    );
  }
  return payload.access_token;
}

/** Removes CR/LF so user input cannot inject extra MIME headers. "Hi\r\nBcc: x" -> "Hi Bcc: x" */
function cleanHeader(value: string) {
  return value.replace(/[\r\n]+/g, " ").trim();
}
/** RFC 2047 encoded-word so non-ASCII subjects survive. "Rappel €" -> "=?UTF-8?B?UmFwcGVsIOKCrA==?=" */
function encodeHeader(value: string) {
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}
/** Escapes the plain-text body before wrapping it in HTML. "<b>" -> "&lt;b&gt;" */
function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
  );
}
/** base64url without padding, the format Gmail's `raw` field expects. */
function base64Url(input: Buffer | string) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Loads the invoice's primary document so it can be attached to the email.
 * Source: Cloudinary (`storage_url`) if set, else local disk under uploads/
 * (the resolved path must stay inside UPLOAD_ROOT, which blocks "../" tricks).
 *
 * Example: invoiceAttachment("org1…", "f1…")
 *   -> { filename: "INV-104.jpg", mimeType: "image/jpeg", content: <Buffer …> }
 *   null fileId -> null (email is sent without attachment)
 */
async function invoiceAttachment(organizationId: string, fileId: string | null) {
  if (!fileId) return null;
  const [file] = isUuid(fileId)
    ? await db
        .select()
        .from(fileAssets)
        .where(
          and(
            eq(fileAssets.id, fileId),
            eq(fileAssets.organizationId, organizationId),
            eq(fileAssets.purpose, "invoice_document"),
          ),
        )
        .limit(1)
    : [];
  if (!file)
    throw new AppError("NOT_FOUND", "Invoice document not found for this organization", 404);
  const localPath = file.storagePath ? path.resolve(UPLOAD_ROOT, file.storagePath) : null;
  let content: Buffer;
  if (file.storageUrl) {
    const response = await fetch(file.storageUrl);
    if (!response.ok)
      throw new AppError("FILE_CONTENT_UNAVAILABLE", "Invoice document could not be loaded", 502);
    content = Buffer.from(await response.arrayBuffer());
  } else if (localPath && localPath.startsWith(`${UPLOAD_ROOT}${path.sep}`)) {
    try {
      content = await fs.readFile(localPath);
    } catch {
      throw new AppError("FILE_CONTENT_UNAVAILABLE", "Invoice document could not be loaded", 404);
    }
  } else {
    throw new AppError("FILE_CONTENT_UNAVAILABLE", "Invoice document content is unavailable", 404);
  }
  return { filename: file.originalFilename, mimeType: file.mimeType, content };
}

type SendEmailInput = {
  customerId: string;
  invoiceId?: string;
  recipientEmail: string;
  subject: string;
  body: string;
};

/**
 * Sends an email from the org's connected Gmail account (POST /api/v1/gmail/send).
 *
 * STEPS
 *   1. In parallel: load the org's connection (connected OR reauthorization_required)
 *      and check the customer belongs to the org.
 *      404 NOT_FOUND (customer) is checked first, then 409 GMAIL_NOT_CONNECTED.
 *   2. Re-validate recipient / subject / body (defence in depth after Zod).
 *   3. If invoiceId given: it must belong to this customer + org (404 otherwise);
 *      load its primary document as an attachment.
 *   4. INSERT a gmail_emails history row with status "failed" and reason
 *      "Sending is in progress" — so a crash mid-send still leaves a failed record.
 *   5. Inside try:
 *        a. a connection flagged reauthorization_required -> 409
 *        b. refresh token -> access token
 *        c. build a multipart MIME message (HTML body + optional attachment)
 *        d. POST it base64url-encoded to Gmail's messages/send
 *        e. mark the row "sent" with Gmail's message id; stamp lastSuccessfulEmailAt
 *   6. On any error: if Google says "insufficient authentication scopes", flag the
 *      connection and convert to 409 GMAIL_REAUTH_REQUIRED; store the error message
 *      (max 1000 chars) on the history row; rethrow.
 *
 * EXAMPLE
 *   input:  { customerId: "c1…", invoiceId: "i1…", recipientEmail: "AP@Acme.test",
 *             subject: "Payment reminder: INV-104", body: "Dear team,\nINV-104 is overdue." }
 *   output: { id: "e1…", gmailMessageId: "18c2f3a9b7d1e0f4", sentAt: 2026-11-29T09:30:00.000Z }
 */
export async function sendGmail(actor: AuthContext, input: SendEmailInput) {
  const organizationId = actor.organizationId!;
  const [[connection], [customer]] = await Promise.all([
    db
      .select()
      .from(gmailConnections)
      .where(
        and(
          eq(gmailConnections.organizationId, organizationId),
          inArray(gmailConnections.status, ["connected", "reauthorization_required"]),
        ),
      )
      .limit(1),
    isUuid(input.customerId)
      ? db
          .select({ id: customers.id })
          .from(customers)
          .where(
            and(eq(customers.id, input.customerId), eq(customers.organizationId, organizationId)),
          )
          .limit(1)
      : Promise.resolve([]),
  ]);
  if (!customer) throw new AppError("NOT_FOUND", "Customer not found for this organization", 404);
  if (!connection)
    throw new AppError(
      "GMAIL_NOT_CONNECTED",
      "Connect Gmail in Settings before sending email",
      409,
    );
  const recipient = input.recipientEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))
    throw new AppError("VALIDATION_ERROR", "Enter a valid recipient email address", 400);
  if (
    !input.subject.trim() ||
    input.subject.length > 998 ||
    !input.body.trim() ||
    input.body.length > 100_000
  )
    throw new AppError(
      "VALIDATION_ERROR",
      "Subject and email body are required and must fit within the allowed length",
      400,
    );

  const invoice = input.invoiceId
    ? isUuid(input.invoiceId)
      ? ((
          await db
            .select({
              id: invoices.id,
              primaryFileAssetId: invoices.primaryFileAssetId,
              customerId: invoices.customerId,
            })
            .from(invoices)
            .where(
              and(
                eq(invoices.id, input.invoiceId),
                eq(invoices.organizationId, organizationId),
                eq(invoices.customerId, customer.id),
              ),
            )
            .limit(1)
        )[0] ?? null)
      : null
    : null;
  if (input.invoiceId && !invoice)
    throw new AppError("NOT_FOUND", "Invoice not found for this customer and organization", 404);

  const attachment = await invoiceAttachment(
    organizationId,
    invoice?.primaryFileAssetId ? String(invoice.primaryFileAssetId) : null,
  );
  const [history] = await db
    .insert(gmailEmails)
    .values({
      organizationId,
      userId: actor.userId,
      customerId: customer.id,
      invoiceId: invoice ? invoice.id : null,
      senderEmail: connection.email.trim().toLowerCase(),
      recipientEmail: recipient,
      subject: input.subject.trim(),
      body: input.body,
      sentAt: new Date(),
      status: "failed",
      failureReason: "Sending is in progress",
    })
    .returning({ id: gmailEmails.id, sentAt: gmailEmails.sentAt });
  if (!history) throw new Error("Gmail history insert returned no row");
  try {
    if (connection.status === "reauthorization_required")
      throw new AppError(
        "GMAIL_REAUTH_REQUIRED",
        "Reconnect Gmail in Settings before sending email",
        409,
      );
    const token = await accessToken(connection);
    // MIME layout produced below (CRLF line endings, base64 wrapped at 76 chars):
    //   From / To / Subject / MIME-Version / Content-Type: multipart/mixed; boundary="…"
    //   --boundary  text/html part        (the escaped body, newlines -> <br>)
    //   --boundary  attachment part       (only when the invoice has a document)
    //   --boundary--
    const boundary = `payment-recovery-${randomBytes(18).toString("hex")}`;
    const htmlBase64 = Buffer.from(`<div>${escapeHtml(input.body).replace(/\n/g, "<br>")}</div>`)
      .toString("base64")
      .replace(/.{1,76}/g, "$&\r\n");
    const text = `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${htmlBase64}\r\n`;
    const mime = [
      `From: ${cleanHeader(connection.email)}`,
      `To: ${cleanHeader(recipient)}`,
      `Subject: ${encodeHeader(cleanHeader(input.subject))}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/${attachment ? "mixed" : "alternative"}; boundary=\"${boundary}\"`,
      "",
      text,
      ...(attachment
        ? [
            `--${boundary}\r\nContent-Type: ${attachment.mimeType}; name*=UTF-8''${encodeURIComponent(attachment.filename)}\r\nContent-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${attachment.content.toString("base64").replace(/.{1,76}/g, "$&\r\n")}\r\n`,
          ]
        : []),
      `--${boundary}--`,
    ].join("\r\n");
    const sent = await googleJson<{ id: string }>(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ raw: base64Url(mime) }),
      },
    );
    // PERF NOTE: these two updates are independent and could run with Promise.all,
    // but today a failure in the first skips the second; left sequential to keep that.
    await db
      .update(gmailEmails)
      .set({ status: "sent", gmailMessageId: sent.id, failureReason: null })
      .where(eq(gmailEmails.id, history.id));
    await db
      .update(gmailConnections)
      .set({ lastSuccessfulEmailAt: new Date() })
      .where(eq(gmailConnections.id, connection.id));
    return { id: history.id, gmailMessageId: sent.id, sentAt: history.sentAt };
  } catch (error) {
    let reportedError = error;
    if (
      error instanceof AppError &&
      error.code === "GMAIL_PROVIDER_ERROR" &&
      error.message.toLowerCase().includes("insufficient authentication scopes")
    ) {
      await db
        .update(gmailConnections)
        .set({ status: "reauthorization_required" })
        .where(eq(gmailConnections.id, connection.id));
      reportedError = new AppError(
        "GMAIL_REAUTH_REQUIRED",
        "This Gmail connection lacks the gmail.send permission. Disconnect Gmail, then reconnect and approve the send permission.",
        409,
      );
    }
    await db
      .update(gmailEmails)
      .set({
        failureReason:
          reportedError instanceof Error
            ? reportedError.message.slice(0, 1000)
            : "Gmail send failed",
      })
      .where(eq(gmailEmails.id, history.id));
    throw reportedError;
  }
}
