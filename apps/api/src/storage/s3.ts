import { Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createId } from "@paralleldrive/cuid2";
import { config } from "dotenv-mono";

config();

const DEFAULT_MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_PRESIGN_TTL_SECONDS = 300;

const allowedImageMimeTypes = new Set([
  "image/apng",
  "image/avif",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

export function isImageContentType(contentType: string) {
  return allowedImageMimeTypes.has(contentType.toLowerCase());
}

type UploadSurface = "description" | "comment";

export type ContentAssetOwnerType =
  | "task_description"
  | "task_comment"
  | "document"
  | "document_comment"
  | "goal_checkin";

export type ContentAssetUploadContext = {
  workspaceId: string;
  ownerType: ContentAssetOwnerType;
  ownerId: string;
  filename: string;
  contentType: string;
};

type StorageConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string;
  keyPrefix: string;
  forcePathStyle: boolean;
  maxImageUploadBytes: number;
  presignTtlSeconds: number;
};

type TaskImageUploadContext = {
  workspaceId: string;
  projectId: string;
  taskId: string;
  surface: UploadSurface;
  filename: string;
  contentType: string;
};

type TaskImageUploadUrl = {
  key: string;
  uploadUrl: string;
  headers: Record<string, string>;
};

export type AssetObject = {
  body: unknown;
  contentType: string | undefined;
  contentLength: number | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
};

let clientCache:
  | {
      cacheKey: string;
      client: S3Client;
    }
  | undefined;

function env(name: string) {
  return process.env[name]?.trim() || "";
}

export function parseBoolean(value: string | undefined, fallback: boolean) {
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim().toLowerCase() === "true";
}

export function parsePositiveInt(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value?.trim() || "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/**
 * Resolves static S3 credentials from the access key pair.
 *
 * Returns the explicit credentials only when BOTH the access key id and secret
 * are provided. When neither is set, returns `undefined` so the AWS SDK falls
 * back to its default credential provider chain (EC2 instance profile, ECS task
 * role, EKS IRSA, environment variables, or shared config) — enabling
 * IAM-role-based access without static keys.
 *
 * Throws when exactly one of the two is set, since that is almost always a
 * misconfiguration rather than an intentional fallback.
 */
export function resolveS3Credentials(
  accessKeyId: string,
  secretAccessKey: string,
): { accessKeyId: string; secretAccessKey: string } | undefined {
  const hasAccessKeyId = Boolean(accessKeyId);
  const hasSecretAccessKey = Boolean(secretAccessKey);

  if (hasAccessKeyId !== hasSecretAccessKey) {
    throw new Error(
      "Incomplete S3 credentials. Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default AWS credential provider chain (IAM role / IRSA / environment).",
    );
  }

  if (hasAccessKeyId && hasSecretAccessKey) {
    return { accessKeyId, secretAccessKey };
  }

  return undefined;
}

function getStorageConfig(): StorageConfig {
  const endpoint = env("S3_ENDPOINT");
  const bucket = env("S3_BUCKET");
  const accessKeyId = env("S3_ACCESS_KEY_ID");
  const secretAccessKey = env("S3_SECRET_ACCESS_KEY");

  if (!endpoint || !bucket) {
    throw new Error(
      "S3 uploads are not configured. Set S3_ENDPOINT and S3_BUCKET (and either both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default AWS credential provider chain / IAM role).",
    );
  }

  // Validate the access key pair early so misconfiguration surfaces here rather
  // than as an opaque signing error later.
  resolveS3Credentials(accessKeyId, secretAccessKey);

  return {
    endpoint,
    region: env("S3_REGION") || "us-east-1",
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl: env("S3_PUBLIC_BASE_URL") || undefined,
    keyPrefix: env("S3_KEY_PREFIX"),
    forcePathStyle: parseBoolean(process.env.S3_FORCE_PATH_STYLE, true),
    maxImageUploadBytes: parsePositiveInt(
      process.env.S3_MAX_IMAGE_UPLOAD_BYTES,
      DEFAULT_MAX_IMAGE_UPLOAD_BYTES,
    ),
    presignTtlSeconds: parsePositiveInt(
      process.env.S3_PRESIGN_TTL_SECONDS,
      DEFAULT_PRESIGN_TTL_SECONDS,
    ),
  };
}

function getMaxImageUploadBytes() {
  return parsePositiveInt(
    process.env.S3_MAX_IMAGE_UPLOAD_BYTES,
    DEFAULT_MAX_IMAGE_UPLOAD_BYTES,
  );
}

/** SPEC-2026-12-06 T4: shared upload size cap (document assets use the
 * same S3_MAX_IMAGE_UPLOAD_BYTES configuration). */
export function getMaxUploadBytes() {
  return getMaxImageUploadBytes();
}

export function getPresignTtlSeconds() {
  return parsePositiveInt(
    process.env.S3_PRESIGN_TTL_SECONDS,
    DEFAULT_PRESIGN_TTL_SECONDS,
  );
}

function getClient(config: StorageConfig) {
  const cacheKey = JSON.stringify({
    endpoint: config.endpoint,
    region: config.region,
    accessKeyId: config.accessKeyId,
    bucket: config.bucket,
    forcePathStyle: config.forcePathStyle,
  });

  if (clientCache?.cacheKey === cacheKey) {
    return clientCache.client;
  }

  const clientConfig: S3ClientConfig = {
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    // Avoid auto-injecting checksum params for presigned PUT URLs. Some
    // S3-compatible providers (e.g. Garage/R2) reject mismatched hoisted CRCs.
    requestChecksumCalculation: "WHEN_REQUIRED",
  };

  const credentials = resolveS3Credentials(
    config.accessKeyId,
    config.secretAccessKey,
  );

  // Only pin explicit credentials when both keys are provided. Otherwise leave
  // `credentials` unset so the AWS SDK resolves them from its default provider
  // chain (EC2 instance profile, ECS task role, EKS IRSA, env, shared config),
  // which is how IAM-role-based access works.
  if (credentials) {
    clientConfig.credentials = credentials;
  }

  const client = new S3Client(clientConfig);
  clientCache = { cacheKey, client };
  return client;
}

export function sanitizePathSegment(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "") || "file"
  );
}

export function getFileExtension(filename: string) {
  const normalized = filename.trim();
  const extension = normalized.includes(".")
    ? normalized.split(".").pop() || ""
    : "";

  return sanitizePathSegment(extension).slice(0, 12);
}

export function buildObjectKeyPrefix(
  context: Omit<TaskImageUploadContext, "filename" | "contentType">,
) {
  const surfaceFolder =
    context.surface === "comment" ? "comments" : "descriptions";

  return [
    "workspace",
    sanitizePathSegment(context.workspaceId),
    "project",
    sanitizePathSegment(context.projectId),
    "task",
    sanitizePathSegment(context.taskId),
    surfaceFolder,
  ].join("/");
}

export function buildObjectKey(context: TaskImageUploadContext) {
  const extension = getFileExtension(context.filename);
  const objectKeyPrefix = buildObjectKeyPrefix(context);
  const timestamp = Date.now();
  const randomId = createId();

  const baseName = sanitizePathSegment(
    context.filename.replace(/\.[^/.]+$/, "") || "image",
  ).slice(0, 64);

  const fileName = extension
    ? `${baseName}-${timestamp}-${randomId}.${extension}`
    : `${baseName}-${timestamp}-${randomId}`;

  return `${objectKeyPrefix}/${fileName}`;
}

export function buildContentAssetKeyPrefix(
  context: Omit<ContentAssetUploadContext, "filename" | "contentType">,
) {
  return [
    "workspace",
    sanitizePathSegment(context.workspaceId),
    "content",
    sanitizePathSegment(context.ownerType),
    sanitizePathSegment(context.ownerId),
  ].join("/");
}

export function buildContentAssetObjectKey(context: ContentAssetUploadContext) {
  const extension = getFileExtension(context.filename);
  const prefix = buildContentAssetKeyPrefix(context);
  const baseName = sanitizePathSegment(
    context.filename.replace(/\.[^/.]+$/, "") || "file",
  ).slice(0, 64);
  const suffix = `${Date.now()}-${createId()}`;
  return `${prefix}/${extension ? `${baseName}-${suffix}.${extension}` : `${baseName}-${suffix}`}`;
}

export function applyKeyPrefix(prefix: string, key: string) {
  if (!prefix) return key;
  const trimmed = prefix.replace(/\/+$/, "");
  return `${trimmed}/${key}`;
}

export function validateTaskAssetUploadInput(
  contentType: string,
  size: number,
) {
  const maxImageUploadBytes = getMaxImageUploadBytes();

  if (!contentType.trim()) {
    throw new Error("A valid content type is required.");
  }

  if (size <= 0) {
    throw new Error("Upload size must be greater than zero.");
  }

  if (size > maxImageUploadBytes) {
    throw new Error(
      `Upload exceeds the maximum upload size of ${Math.floor(maxImageUploadBytes / (1024 * 1024))}MB.`,
    );
  }
}

// SPEC-2026-10-22 full-project-share-link: owner-approved MIME allowlist for
// capability uploads. Everything not listed is rejected — no HTML/SVG, no
// scripts/executables, no archives, no application/octet-stream uploads.
const fullLinkAllowedMimeTypes = new Set([
  ...allowedImageMimeTypes,
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/xml",
  "text/xml",
]);

export function isFullLinkAllowedContentType(contentType: string): boolean {
  return fullLinkAllowedMimeTypes.has(
    contentType.toLowerCase().split(";")[0]?.trim() ?? "",
  );
}

export function validateFullLinkUploadInput(contentType: string, size: number) {
  if (!isFullLinkAllowedContentType(contentType)) {
    throw new Error(
      "This file type is not allowed through a share link. Allowed: images, PDF, Word, Excel, PowerPoint, plain text, Markdown, CSV, JSON, XML.",
    );
  }
  validateTaskAssetUploadInput(contentType, size);
}

export async function createTaskImageUploadUrl(
  context: TaskImageUploadContext,
): Promise<TaskImageUploadUrl> {
  const config = getStorageConfig();
  const client = getClient(config);
  const rawKey = buildObjectKey(context);
  const key = applyKeyPrefix(config.keyPrefix, rawKey);

  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: context.contentType,
  });

  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: config.presignTtlSeconds,
  });

  return {
    key,
    uploadUrl,
    headers: {
      "Content-Type": context.contentType,
    },
  };
}

export async function createContentAssetUploadUrl(
  context: ContentAssetUploadContext,
): Promise<TaskImageUploadUrl> {
  const config = getStorageConfig();
  const client = getClient(config);
  const rawKey = buildContentAssetObjectKey(context);
  const key = applyKeyPrefix(config.keyPrefix, rawKey);
  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: context.contentType,
  });
  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: config.presignTtlSeconds,
  });
  return {
    key,
    uploadUrl,
    headers: { "Content-Type": context.contentType },
  };
}

export function assertStorageConfigured() {
  return getStorageConfig();
}

export function assertContentAssetKeyMatchesContext(
  key: string,
  context: Omit<ContentAssetUploadContext, "filename" | "contentType">,
) {
  const config = getStorageConfig();
  const prefix = buildContentAssetKeyPrefix(context);
  const fullPrefix = `${applyKeyPrefix(config.keyPrefix, prefix)}/`;
  return key.startsWith(fullPrefix);
}

export function assertTaskImageKeyMatchesContext(
  key: string,
  context: Omit<TaskImageUploadContext, "filename" | "contentType">,
) {
  const config = getStorageConfig();
  const objectPrefix = buildObjectKeyPrefix(context);
  const fullPrefix = `${applyKeyPrefix(config.keyPrefix, objectPrefix)}/`;
  return key.startsWith(fullPrefix);
}

export async function getPrivateObjectMeta(key: string): Promise<{
  contentType: string | undefined;
  contentLength: number | undefined;
  etag: string | undefined;
}> {
  const config = getStorageConfig();
  const client = getClient(config);
  const response = await client.send(
    new HeadObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }),
  );
  return {
    contentType: response.ContentType,
    contentLength: response.ContentLength,
    etag: response.ETag,
  };
}

export async function getPrivateObjectPrefix(
  key: string,
  maxBytes = 64,
): Promise<Uint8Array> {
  const config = getStorageConfig();
  const client = getClient(config);
  const response = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Range: `bytes=0-${Math.max(0, maxBytes - 1)}`,
    }),
  );
  if (!response.Body) {
    throw new Error("Storage object body is missing.");
  }
  if (!("transformToByteArray" in response.Body)) {
    throw new Error("Storage object body cannot be read as bytes.");
  }
  return new Uint8Array(await response.Body.transformToByteArray());
}

export async function getPrivateObject(key: string): Promise<AssetObject> {
  const config = getStorageConfig();
  const client = getClient(config);
  const response = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }),
  );

  if (!response.Body) {
    throw new Error("Storage object body is missing.");
  }

  const body =
    "transformToWebStream" in response.Body
      ? response.Body.transformToWebStream()
      : Readable.toWeb(response.Body as Readable);

  return {
    body,
    contentType: response.ContentType,
    contentLength: response.ContentLength,
    etag: response.ETag,
    lastModified: response.LastModified,
  };
}

export async function deleteS3Object(key: string): Promise<void> {
  const config = getStorageConfig();
  const client = getClient(config);
  await client.send(
    new DeleteObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }),
  );
}

// SPEC-2026-12-06 T4: immutable finalized keys live under a prefix no
// upload-ticket route accepts (ticket keys are workspace/<ws>/content/...),
// so a presigned PUT can never address finalized bytes.
export function buildFinalizedContentObjectKey(
  context: ContentAssetUploadContext,
) {
  const extension = getFileExtension(context.filename);
  const baseName = sanitizePathSegment(
    context.filename.replace(/\.[^/.]+$/, "") || "file",
  ).slice(0, 64);
  const suffix = `${Date.now()}-${createId()}`;
  const rawKey = [
    "workspace",
    sanitizePathSegment(context.workspaceId),
    "finalized",
    sanitizePathSegment(context.ownerType),
    sanitizePathSegment(context.ownerId),
    extension ? `${baseName}-${suffix}.${extension}` : `${baseName}-${suffix}`,
  ].join("/");
  return applyKeyPrefix(getStorageConfig().keyPrefix, rawKey);
}

/**
 * Conditional server-side copy of exactly the ETag observed by HEAD.
 * Fails when the source changed since (CopySourceIfMatch) or the provider
 * cannot honor it — callers fail closed. An ABA rewrite returning to the
 * same ETag is undetectable by construction; only the immutable
 * destination (re-validated by the caller) is ever published.
 */
export async function copyPrivateObjectConditional(
  sourceKey: string,
  destKey: string,
  sourceEtag: string,
): Promise<void> {
  const config = getStorageConfig();
  const client = getClient(config);
  await client.send(
    new CopyObjectCommand({
      Bucket: config.bucket,
      Key: destKey,
      CopySource: `${config.bucket}/${sourceKey
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      CopySourceIfMatch: sourceEtag,
    }),
  );
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function hasContainerBrand(bytes: Uint8Array, brands: string[]): boolean {
  if (asciiAt(bytes, 4, 4) !== "ftyp") return false;
  for (let offset = 8; offset + 4 <= bytes.length; offset += 4) {
    if (brands.includes(asciiAt(bytes, offset, 4))) return true;
  }
  return false;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return [137, 80, 78, 71, 13, 10, 26, 10].every(
    (value, index) => bytes[index] === value,
  );
}

/** Magic-byte check for declared image types (moved from share/full-write
 * so the authenticated document finalizer shares one implementation). */
export function hasValidImageSignature(
  contentType: string,
  bytes: Uint8Array,
): boolean {
  switch (contentType) {
    case "image/png":
    case "image/apng":
      return hasPngSignature(bytes);
    case "image/jpeg":
    case "image/jpg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return ["GIF87a", "GIF89a"].includes(asciiAt(bytes, 0, 6));
    case "image/webp":
      return asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP";
    case "image/avif":
      return hasContainerBrand(bytes, ["avif", "avis"]);
    case "image/heic":
      return hasContainerBrand(bytes, ["heic", "heix", "hevc", "hevx"]);
    case "image/heif":
      return hasContainerBrand(bytes, [
        "heif",
        "heim",
        "heis",
        "hevc",
        "hevx",
        "mif1",
        "msf1",
      ]);
    default:
      return false;
  }
}
