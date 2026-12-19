"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AttachmentCategory,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_SINGLE_ATTACHMENT_BYTES,
  type SerializedMessageAttachment,
  type UploadedAttachmentSummary,
  classifyAttachmentFile,
  formatByteSize,
} from "@/lib/attachments/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

export interface ComposerAttachmentItem {
  localId: string;
  threadId: string;
  attachmentId?: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  category: AttachmentCategory;
  status: "uploading" | "parsing" | "ready" | "error";
  progress: number;
  localPreviewUrl?: string;
  summary?: UploadedAttachmentSummary;
  errorMessage?: string;
  isQuotaExceeded?: boolean;
}

interface PresignResponsePayload {
  ok?: boolean;
  code?: string;
  error?: string;
  attachmentId?: string;
  uploadUrl?: string;
  contentType?: string;
}

interface CompleteResponsePayload {
  ok?: boolean;
  code?: string;
  error?: string;
  attachment?: UploadedAttachmentSummary;
}

const IMAGE_MAX_DIMENSION = 2048;
const IMAGE_COMPRESS_THRESHOLD_BYTES = 900 * 1024;
// Vercel Serverless 单请求体安全阈值（4.2 MB），用于 R2 未配 CORS 时的自动服务端中转回退判断
const SERVER_FALLBACK_MAX_BYTES = Math.floor(4.2 * 1024 * 1024);

async function compressImageFileIfNeeded(file: File): Promise<File> {
  const lowerType = file.type.toLowerCase();
  // GIF 动图与小体积图片保持原样，避免丢失动画或二次有损压缩
  if (
    lowerType === "image/gif" ||
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return file;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    const maxSide = Math.max(width, height);

    if (
      maxSide <= IMAGE_MAX_DIMENSION &&
      file.size <= IMAGE_COMPRESS_THRESHOLD_BYTES
    ) {
      return file;
    }

    const scale =
      maxSide > IMAGE_MAX_DIMENSION ? IMAGE_MAX_DIMENSION / maxSide : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;

    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const outMime =
      lowerType === "image/png" || lowerType === "image/webp"
        ? "image/webp"
        : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, outMime, 0.86);
    });

    if (!blob || blob.size >= file.size) {
      return file;
    }

    const ext = outMime === "image/webp" ? ".webp" : ".jpg";
    const baseName = file.name.replace(/\.[^.]+$/, "");
    return new File([blob], `${baseName}${ext}`, {
      type: outMime,
      lastModified: Date.now(),
    });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

function uploadViaXhrPut(params: {
  url: string;
  file: File;
  contentType: string;
  signal: AbortSignal;
  onProgress: (percent: number) => void;
}): Promise<{ ok: true } | { ok: false; isCorsOrNetwork: boolean; message: string }> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", params.url, true);
    xhr.setRequestHeader("Content-Type", params.contentType);

    const onAbort = () => {
      xhr.abort();
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
    };
    params.signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      params.signal.removeEventListener("abort", onAbort);
    };

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        const pct = Math.min(90, Math.max(5, Math.round((evt.loaded / evt.total) * 90)));
        params.onProgress(pct);
      }
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ ok: true });
        return;
      }
      resolve({
        ok: false,
        isCorsOrNetwork: false,
        message: `直传 Cloudflare R2 失败 (HTTP ${xhr.status})`,
      });
    };

    xhr.onerror = () => {
      cleanup();
      resolve({
        ok: false,
        isCorsOrNetwork: xhr.status === 0,
        message: "直传 Cloudflare R2 网络或 CORS 受阻",
      });
    };

    xhr.send(params.file);
  });
}

export function useAttachmentUpload(activeThreadId: string | null) {
  const storeApi = useWorkbenchStoreApi();
  const [itemsByThread, setItemsByThread] = useState<
    Record<string, ComposerAttachmentItem[]>
  >({});
  const [quotaErrorByThread, setQuotaErrorByThread] = useState<
    Record<string, string | null>
  >({});

  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const itemsByThreadRef = useRef(itemsByThread);
  itemsByThreadRef.current = itemsByThread;

  // 组件卸载时释放所有临时 blob 预览 URL 并中断在途请求
  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      for (const ctrl of controllers.values()) {
        ctrl.abort();
      }
      controllers.clear();
      for (const list of Object.values(itemsByThreadRef.current)) {
        for (const item of list) {
          if (item.localPreviewUrl) {
            URL.revokeObjectURL(item.localPreviewUrl);
          }
        }
      }
    };
  }, []);

  const currentItems = useMemo(
    () => (activeThreadId ? (itemsByThread[activeThreadId] ?? []) : []),
    [activeThreadId, itemsByThread]
  );

  const quotaError = activeThreadId
    ? (quotaErrorByThread[activeThreadId] ?? null)
    : null;

  const dismissQuotaError = useCallback(() => {
    if (!activeThreadId) return;
    setQuotaErrorByThread((prev) => ({
      ...prev,
      [activeThreadId]: null,
    }));
  }, [activeThreadId]);

  const patchThreadItem = useCallback(
    (
      threadId: string,
      localId: string,
      updater: (prev: ComposerAttachmentItem) => ComposerAttachmentItem | null
    ) => {
      setItemsByThread((prev) => {
        const list = prev[threadId];
        if (!list) return prev;
        const nextList: ComposerAttachmentItem[] = [];
        let changed = false;
        for (const item of list) {
          if (item.localId !== localId) {
            nextList.push(item);
            continue;
          }
          changed = true;
          const updated = updater(item);
          if (updated) {
            nextList.push(updated);
          } else if (item.localPreviewUrl) {
            URL.revokeObjectURL(item.localPreviewUrl);
          }
        }
        if (!changed) return prev;
        return {
          ...prev,
          [threadId]: nextList,
        };
      });
    },
    []
  );

  const removeAttachment = useCallback(
    async (localId: string) => {
      if (!activeThreadId) return;
      const targetThreadId = activeThreadId;
      const existing = (itemsByThreadRef.current[targetThreadId] ?? []).find(
        (item) => item.localId === localId
      );

      const ctrl = controllersRef.current.get(localId);
      if (ctrl) {
        ctrl.abort();
        controllersRef.current.delete(localId);
      }

      patchThreadItem(targetThreadId, localId, () => null);

      if (existing?.attachmentId) {
        const serverId = existing.attachmentId;
        try {
          await fetch(`/api/agent/attachments/${encodeURIComponent(serverId)}`, {
            method: "DELETE",
          });
        } catch {
          // 服务端另有 10 分钟孤儿预占回收兜底
        }
      }
    },
    [activeThreadId, patchThreadItem]
  );

  const uploadSingleItem = useCallback(
    async (params: {
      threadId: string;
      localId: string;
      rawFile: File;
      category: AttachmentCategory;
      normalizedMimeType: string;
      quotaAbortedRef: { current: boolean };
    }) => {
      const {
        threadId,
        localId,
        rawFile,
        category,
        normalizedMimeType,
        quotaAbortedRef,
      } = params;

      if (quotaAbortedRef.current) {
        patchThreadItem(threadId, localId, () => null);
        return;
      }

      const controller = new AbortController();
      controllersRef.current.set(localId, controller);

      try {
        const effectiveFile =
          category === "image"
            ? await compressImageFileIfNeeded(rawFile)
            : rawFile;

        if (controller.signal.aborted || quotaAbortedRef.current) return;

        const effectiveClassified = classifyAttachmentFile(
          effectiveFile.name,
          effectiveFile.type || normalizedMimeType
        );
        const contentType = effectiveClassified.ok
          ? effectiveClassified.normalizedMimeType
          : normalizedMimeType;

        patchThreadItem(threadId, localId, (prev) => ({
          ...prev,
          filename: effectiveFile.name,
          mimeType: contentType,
          byteSize: effectiveFile.size,
          progress: 5,
        }));

        // 1. 预占 Cloudflare R2 10GB (95% 阈值) 配额并获取预签名上传凭证
        const presignRes = await fetch("/api/agent/attachments/presign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            filename: effectiveFile.name,
            mimeType: contentType,
            byteSize: effectiveFile.size,
          }),
          signal: controller.signal,
        });

        const presignJson = (await presignRes
          .json()
          .catch(() => ({}))) as PresignResponsePayload;

        if (!presignRes.ok || !presignJson.ok || !presignJson.attachmentId || !presignJson.uploadUrl) {
          const isQuota =
            presignRes.status === 507 ||
            presignJson.code === "R2_QUOTA_EXCEEDED";
          const errText =
            presignJson.error ||
            (isQuota
              ? "Cloudflare R2 存储空间已达到 10GB 预算阈值，禁止上传"
              : "获取附件上传凭证失败");

          if (isQuota) {
            quotaAbortedRef.current = true;
            setQuotaErrorByThread((prev) => ({
              ...prev,
              [threadId]: errText,
            }));
            storeApi.getState().pushToast({
              kind: "error",
              position: "top-center",
              durationMs: 8000,
              text: errText,
            });
            patchThreadItem(threadId, localId, () => null);
            return;
          }

          throw new Error(errText);
        }

        const serverAttachmentId = presignJson.attachmentId;
        const resolvedContentType = presignJson.contentType || contentType;

        patchThreadItem(threadId, localId, (prev) => ({
          ...prev,
          attachmentId: serverAttachmentId,
          progress: 12,
        }));

        // 2. 浏览器直传 Cloudflare R2（若未配置 R2 CORS 则自动回退服务端安全中转）
        const putOutcome = await uploadViaXhrPut({
          url: presignJson.uploadUrl,
          file: effectiveFile,
          contentType: resolvedContentType,
          signal: controller.signal,
          onProgress: (pct) => {
            patchThreadItem(threadId, localId, (prev) => ({
              ...prev,
              progress: pct,
            }));
          },
        });

        if (!putOutcome.ok) {
          if (putOutcome.isCorsOrNetwork) {
            const isLocalhost =
              typeof window !== "undefined" &&
              (window.location.hostname === "localhost" ||
                window.location.hostname === "127.0.0.1");

            if (!isLocalhost && effectiveFile.size > SERVER_FALLBACK_MAX_BYTES) {
              throw new Error(
                "浏览器直传 Cloudflare R2 被 CORS 拦截（文件超过 4.2MB 无法走服务端中转），请运行 bun run r2:setup-cors 配置存储桶跨域规则"
              );
            }

            patchThreadItem(threadId, localId, (prev) => ({
              ...prev,
              status: "parsing",
              progress: 85,
            }));

            const fallbackRes = await fetch(
              `/api/agent/attachments/${encodeURIComponent(serverAttachmentId)}`,
              {
                method: "PUT",
                headers: {
                  "Content-Type": resolvedContentType,
                },
                body: effectiveFile,
                signal: controller.signal,
              }
            );
            const fallbackJson = (await fallbackRes
              .json()
              .catch(() => ({}))) as CompleteResponsePayload;

            if (!fallbackRes.ok || !fallbackJson.ok || !fallbackJson.attachment) {
              const isQuota =
                fallbackRes.status === 507 ||
                fallbackJson.code === "R2_QUOTA_EXCEEDED";
              const msg = fallbackJson.error || "服务端上传并解析附件失败";
              if (isQuota) {
                quotaAbortedRef.current = true;
                setQuotaErrorByThread((prev) => ({
                  ...prev,
                  [threadId]: msg,
                }));
                storeApi.getState().pushToast({
                  kind: "error",
                  position: "top-center",
                  durationMs: 8000,
                  text: msg,
                });
                patchThreadItem(threadId, localId, () => null);
                return;
              }
              throw new Error(msg);
            }

            const finalized = fallbackJson.attachment;
            patchThreadItem(threadId, localId, (prev) => ({
              ...prev,
              status: "ready",
              progress: 100,
              summary: finalized,
            }));
            return;
          }

          throw new Error(putOutcome.message);
        }

        // 3. 通知服务端校验 R2 HeadObject 大小并执行 PDF / Word / Excel / 文本解析
        patchThreadItem(threadId, localId, (prev) => ({
          ...prev,
          status: "parsing",
          progress: 94,
        }));

        const completeRes = await fetch("/api/agent/attachments/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attachmentId: serverAttachmentId }),
          signal: controller.signal,
        });

        const completeJson = (await completeRes
          .json()
          .catch(() => ({}))) as CompleteResponsePayload;

        if (!completeRes.ok || !completeJson.ok || !completeJson.attachment) {
          const isQuota =
            completeRes.status === 507 ||
            completeJson.code === "R2_QUOTA_EXCEEDED";
          const errText = completeJson.error || "解析附件内容失败";
          if (isQuota) {
            quotaAbortedRef.current = true;
            setQuotaErrorByThread((prev) => ({
              ...prev,
              [threadId]: errText,
            }));
            storeApi.getState().pushToast({
              kind: "error",
              position: "top-center",
              durationMs: 8000,
              text: errText,
            });
            patchThreadItem(threadId, localId, () => null);
            return;
          }
          throw new Error(errText);
        }

        const finalized = completeJson.attachment;
        patchThreadItem(threadId, localId, (prev) => ({
          ...prev,
          status: "ready",
          progress: 100,
          summary: finalized,
        }));

        if (finalized.warning) {
          storeApi.getState().pushToast({
            kind: "info",
            durationMs: 6000,
            text: `${finalized.filename}：${finalized.warning}`,
          });
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        const message =
          err instanceof Error ? err.message : "上传或解析附件失败";
        patchThreadItem(threadId, localId, (prev) => ({
          ...prev,
          status: "error",
          errorMessage: message,
        }));
        storeApi.getState().pushToast({
          kind: "error",
          text: `${rawFile.name}：${message}`,
        });
      } finally {
        controllersRef.current.delete(localId);
      }
    },
    [patchThreadItem, storeApi]
  );

  const addFiles = useCallback(
    (incoming: FileList | File[]) => {
      const store = storeApi.getState();
      if (!activeThreadId) {
        store.setNewSessionDialogOpen(true);
        store.setLocalHint("请先选择一个已授权的 GitHub 仓库并新建会话后再上传附件。");
        return;
      }

      const files = Array.from(incoming);
      if (files.length === 0) return;

      setQuotaErrorByThread((prev) => ({
        ...prev,
        [activeThreadId]: null,
      }));

      const existingCount = (itemsByThreadRef.current[activeThreadId] ?? []).length;
      let remainingSlots = Math.max(0, MAX_ATTACHMENTS_PER_TURN - existingCount);
      if (remainingSlots === 0) {
        store.pushToast({
          kind: "error",
          text: `单次消息最多可添加 ${MAX_ATTACHMENTS_PER_TURN} 个附件，请先移除部分已选文件。`,
        });
        return;
      }

      const acceptedTasks: Array<{
        localId: string;
        file: File;
        category: AttachmentCategory;
        normalizedMimeType: string;
        draftItem: ComposerAttachmentItem;
      }> = [];

      for (const file of files) {
        if (remainingSlots <= 0) {
          store.pushToast({
            kind: "info",
            text: `已达到单次 ${MAX_ATTACHMENTS_PER_TURN} 个附件上限，多余文件未添加。`,
          });
          break;
        }

        if (file.size <= 0) {
          store.pushToast({
            kind: "error",
            text: `文件 "${file.name}" 内容为空（0 字节），无法上传。`,
          });
          continue;
        }

        if (file.size > MAX_SINGLE_ATTACHMENT_BYTES) {
          store.pushToast({
            kind: "error",
            text: `文件 "${file.name}" 过大（${formatByteSize(file.size)}），单文件上限为 ${formatByteSize(MAX_SINGLE_ATTACHMENT_BYTES)}。`,
          });
          continue;
        }

        const classified = classifyAttachmentFile(file.name, file.type);
        if (!classified.ok) {
          store.pushToast({
            kind: "error",
            text: classified.reason,
          });
          continue;
        }

        remainingSlots -= 1;
        const localId = `local_${crypto.randomUUID()}`;
        const localPreviewUrl =
          classified.category === "image"
            ? URL.createObjectURL(file)
            : undefined;

        acceptedTasks.push({
          localId,
          file,
          category: classified.category,
          normalizedMimeType: classified.normalizedMimeType,
          draftItem: {
            localId,
            threadId: activeThreadId,
            filename: file.name,
            mimeType: classified.normalizedMimeType,
            byteSize: file.size,
            category: classified.category,
            status: "uploading",
            progress: 2,
            localPreviewUrl,
          },
        });
      }

      if (acceptedTasks.length === 0) return;

      setItemsByThread((prev) => ({
        ...prev,
        [activeThreadId]: [
          ...(prev[activeThreadId] ?? []),
          ...acceptedTasks.map((t) => t.draftItem),
        ],
      }));

      const quotaAbortedRef = { current: false };
      for (const task of acceptedTasks) {
        void uploadSingleItem({
          threadId: activeThreadId,
          localId: task.localId,
          rawFile: task.file,
          category: task.category,
          normalizedMimeType: task.normalizedMimeType,
          quotaAbortedRef,
        });
      }
    },
    [activeThreadId, storeApi, uploadSingleItem]
  );

  const readyAttachments = useMemo<SerializedMessageAttachment[]>(
    () =>
      currentItems
        .filter(
          (item): item is ComposerAttachmentItem & { summary: UploadedAttachmentSummary } =>
            item.status === "ready" && Boolean(item.summary)
        )
        .map((item) => ({
          id: item.summary.id,
          filename: item.summary.filename,
          mimeType: item.summary.mimeType,
          byteSize: item.summary.byteSize,
          category: item.summary.category,
          sandboxPath: item.summary.sandboxPath,
          ...(item.summary.metaLabel ? { metaLabel: item.summary.metaLabel } : {}),
          ...(item.summary.warning ? { warning: item.summary.warning } : {}),
        })),
    [currentItems]
  );

  const hasUploadingOrParsing = useMemo(
    () =>
      currentItems.some(
        (item) => item.status === "uploading" || item.status === "parsing"
      ),
    [currentItems]
  );

  const hasFailedItems = useMemo(
    () => currentItems.some((item) => item.status === "error"),
    [currentItems]
  );

  /**
   * 消息成功派发后清空已发送的附件草稿（不调用远端 DELETE，因为这些附件已正式归属该会话消息）。
   */
  const clearSentAttachments = useCallback(() => {
    if (!activeThreadId) return;
    setItemsByThread((prev) => {
      const list = prev[activeThreadId];
      if (!list || list.length === 0) return prev;
      const remaining: ComposerAttachmentItem[] = [];
      for (const item of list) {
        if (item.status === "ready") {
          if (item.localPreviewUrl) {
            URL.revokeObjectURL(item.localPreviewUrl);
          }
        } else {
          remaining.push(item);
        }
      }
      return {
        ...prev,
        [activeThreadId]: remaining,
      };
    });
  }, [activeThreadId]);

  return {
    items: currentItems,
    readyAttachments,
    hasUploadingOrParsing,
    hasFailedItems,
    quotaError,
    dismissQuotaError,
    addFiles,
    removeAttachment,
    clearSentAttachments,
  };
}
