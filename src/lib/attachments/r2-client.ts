import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  DEFAULT_R2_MAX_STORAGE_BYTES,
  DEFAULT_R2_THRESHOLD_PERCENT,
} from "@/lib/attachments/types";

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  endpoint: string;
}

export interface R2QuotaLimits {
  maxBytes: number;
  thresholdPercent: number;
  thresholdBytes: number;
}

interface CachedR2ClientHolder {
  cacheKey: string;
  client: S3Client;
}

declare global {
  // eslint-disable-next-line no-var
  var __cloudforgeR2Client: CachedR2ClientHolder | undefined;
}

export function isR2Configured(): boolean {
  return Boolean(
    process.env.R2_ACCOUNT_ID?.trim() &&
      process.env.R2_ACCESS_KEY_ID?.trim() &&
      process.env.R2_SECRET_ACCESS_KEY?.trim() &&
      process.env.R2_BUCKET_NAME?.trim()
  );
}

export function getR2Config(): R2Config {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName = process.env.R2_BUCKET_NAME?.trim();

  const missing: string[] = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucketName) missing.push("R2_BUCKET_NAME");

  if (missing.length > 0) {
    throw new Error(
      `未配置 Cloudflare R2 存储环境变量（缺少：${missing.join(", ")}）。请在 .env.local、Vercel 与 Trigger.dev 中补齐 R2 配置后再上传附件。`
    );
  }

  return {
    accountId: accountId!,
    accessKeyId: accessKeyId!,
    secretAccessKey: secretAccessKey!,
    bucketName: bucketName!,
    endpoint: `https://${accountId!}.r2.cloudflarestorage.com`,
  };
}

export function assertR2Configured(): R2Config {
  return getR2Config();
}

export function getR2SecretsForRedaction(): Array<string | undefined> {
  return [
    process.env.R2_SECRET_ACCESS_KEY,
    process.env.R2_ACCESS_KEY_ID,
  ];
}

export function resolveR2QuotaLimits(): R2QuotaLimits {
  const rawMax = process.env.R2_MAX_STORAGE_BYTES?.trim();
  let maxBytes = DEFAULT_R2_MAX_STORAGE_BYTES;
  if (rawMax) {
    const parsedMax = Number.parseInt(rawMax, 10);
    if (Number.isFinite(parsedMax) && parsedMax > 0) {
      maxBytes = parsedMax;
    }
  }

  const rawPercent = process.env.R2_STORAGE_THRESHOLD_PERCENT?.trim();
  let thresholdPercent = DEFAULT_R2_THRESHOLD_PERCENT;
  if (rawPercent) {
    const parsedPct = Number.parseFloat(rawPercent);
    if (Number.isFinite(parsedPct)) {
      thresholdPercent = Math.min(Math.max(parsedPct, 1), 100);
    }
  }

  const thresholdBytes = Math.max(
    1,
    Math.floor((maxBytes * thresholdPercent) / 100)
  );

  return {
    maxBytes,
    thresholdPercent,
    thresholdBytes,
  };
}

function getR2S3Client(): { client: S3Client; config: R2Config } {
  const config = getR2Config();
  const cacheKey = `${config.accountId}:${config.accessKeyId}:${config.endpoint}`;

  if (globalThis.__cloudforgeR2Client?.cacheKey === cacheKey) {
    return {
      client: globalThis.__cloudforgeR2Client.client,
      config,
    };
  }

  // 关键兼容：AWS SDK v3 默认开启 WHEN_SUPPORTED 弹性 CRC32 校验参数，会导致浏览器直传 R2 预签名 URL 报签名/摘要错误
  const client = new S3Client({
    region: "auto",
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  globalThis.__cloudforgeR2Client = {
    cacheKey,
    client,
  };

  return { client, config };
}

export async function createR2PresignedPutUrl(params: {
  key: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds?: number;
}): Promise<{ uploadUrl: string; bucketName: string }> {
  const { client, config } = getR2S3Client();
  const command = new PutObjectCommand({
    Bucket: config.bucketName,
    Key: params.key,
    ContentType: params.contentType,
    ContentLength: params.contentLength,
  });

  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: params.expiresInSeconds ?? 300,
    signableHeaders: new Set(["content-type"]),
  });

  return {
    uploadUrl,
    bucketName: config.bucketName,
  };
}

export async function createR2PresignedGetUrl(params: {
  key: string;
  filename?: string;
  contentType?: string;
  inline?: boolean;
  expiresInSeconds?: number;
}): Promise<string> {
  const { client, config } = getR2S3Client();
  const dispositionType = params.inline !== false ? "inline" : "attachment";
  const encodedFilename = params.filename
    ? encodeURIComponent(params.filename)
    : undefined;

  const command = new GetObjectCommand({
    Bucket: config.bucketName,
    Key: params.key,
    ...(params.contentType ? { ResponseContentType: params.contentType } : {}),
    ...(encodedFilename
      ? {
          ResponseContentDisposition: `${dispositionType}; filename*=UTF-8''${encodedFilename}`,
        }
      : {}),
  });

  return getSignedUrl(client, command, {
    expiresIn: params.expiresInSeconds ?? 600,
  });
}

function isNotFoundS3Error(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    rec.name === "NotFound" ||
    rec.name === "NoSuchKey" ||
    rec.Code === "NoSuchKey" ||
    rec.$metadata?.httpStatusCode === 404
  );
}

export async function headR2Object(key: string): Promise<{
  exists: boolean;
  contentLength: number;
  contentType?: string;
}> {
  const { client, config } = getR2S3Client();
  try {
    const res = await client.send(
      new HeadObjectCommand({
        Bucket: config.bucketName,
        Key: key,
      })
    );
    return {
      exists: true,
      contentLength: res.ContentLength ?? 0,
      contentType: res.ContentType,
    };
  } catch (err) {
    if (isNotFoundS3Error(err)) {
      return { exists: false, contentLength: 0 };
    }
    throw err;
  }
}

export async function getR2ObjectBytes(key: string): Promise<Uint8Array> {
  const { client, config } = getR2S3Client();
  const res = await client.send(
    new GetObjectCommand({
      Bucket: config.bucketName,
      Key: key,
    })
  );
  if (!res.Body) {
    throw new Error(`Cloudflare R2 对象内容为空 (${key})`);
  }
  return res.Body.transformToByteArray();
}

export async function putR2ObjectBytes(params: {
  key: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<void> {
  const { client, config } = getR2S3Client();
  await client.send(
    new PutObjectCommand({
      Bucket: config.bucketName,
      Key: params.key,
      Body: params.bytes,
      ContentType: params.contentType,
      ContentLength: params.bytes.byteLength,
    })
  );
}

/**
 * 批量从 Cloudflare R2 物理删除对象，返回已确认不存在或删除成功的 Key 集合。
 */
export async function deleteR2Objects(keys: string[]): Promise<Set<string>> {
  const uniqueKeys = Array.from(
    new Set(keys.map((k) => k.trim()).filter(Boolean))
  );
  const confirmedDeleted = new Set<string>();
  if (uniqueKeys.length === 0) return confirmedDeleted;

  const { client, config } = getR2S3Client();

  if (uniqueKeys.length === 1) {
    const singleKey = uniqueKeys[0];
    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.bucketName,
          Key: singleKey,
        })
      );
      confirmedDeleted.add(singleKey);
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        confirmedDeleted.add(singleKey);
      }
    }
    return confirmedDeleted;
  }

  for (let i = 0; i < uniqueKeys.length; i += 1000) {
    const batch = uniqueKeys.slice(i, i + 1000);
    try {
      const res = await client.send(
        new DeleteObjectsCommand({
          Bucket: config.bucketName,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: false,
          },
        })
      );

      const failedKeys = new Set(
        (res.Errors ?? [])
          .map((e) => e.Key)
          .filter((k): k is string => Boolean(k))
      );
      for (const key of batch) {
        if (!failedKeys.has(key)) {
          confirmedDeleted.add(key);
        }
      }
    } catch {
      // 批次网络异常时跳过确认，保留配额记录等待下次清理
    }
  }

  return confirmedDeleted;
}

export interface R2BucketInventory {
  bucketName: string;
  totalBytes: number;
  objectCount: number;
  objects: Array<{ key: string; size: number }>;
}

/**
 * 扫描 R2 存储桶内的真实对象列表与字节总量，用于对账非本数据库记录的外部占用，确保总容量严守 10GB 预算。
 */
export async function scanR2BucketInventory(
  maxPages = 50
): Promise<R2BucketInventory> {
  const { client, config } = getR2S3Client();
  let continuationToken: string | undefined;
  let totalBytes = 0;
  let objectCount = 0;
  const objects: Array<{ key: string; size: number }> = [];

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: config.bucketName,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      })
    );

    for (const item of res.Contents ?? []) {
      if (!item.Key) continue;
      const size = item.Size ?? 0;
      totalBytes += size;
      objectCount += 1;
      objects.push({ key: item.Key, size });
    }

    if (!res.IsTruncated || !res.NextContinuationToken) {
      break;
    }
    continuationToken = res.NextContinuationToken;
  }

  return {
    bucketName: config.bucketName,
    totalBytes,
    objectCount,
    objects,
  };
}

export async function configureR2BucketCors(
  allowedOrigins: string[]
): Promise<void> {
  const { client, config } = getR2S3Client();
  await client.send(
    new PutBucketCorsCommand({
      Bucket: config.bucketName,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: allowedOrigins,
            AllowedMethods: ["PUT", "GET", "HEAD"],
            AllowedHeaders: ["*"],
            ExposeHeaders: ["ETag", "Content-Length", "Content-Type"],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    })
  );
}
