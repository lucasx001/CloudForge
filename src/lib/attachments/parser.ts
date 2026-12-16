import {
  type AttachmentCategory,
  getFileExtensionLower,
} from "@/lib/attachments/types";

export interface ParsedAttachmentResult {
  extractedText: string | null;
  metaLabel?: string;
  warning?: string;
}

const SUPPORTED_IMAGE_FORMAT_LABELS: Record<string, string> = {
  png: "PNG",
  jpg: "JPEG",
  jpeg: "JPEG",
  webp: "WebP",
  gif: "GIF",
};

async function parseImageBytes(
  bytes: Uint8Array,
  filename: string
): Promise<ParsedAttachmentResult> {
  const { imageSize } = await import("image-size");
  let result: ReturnType<typeof imageSize>;
  try {
    result = imageSize(bytes);
  } catch {
    throw new Error(
      `文件 "${filename}" 不是合法的 PNG / JPEG / WebP / GIF 图像内容`
    );
  }

  const normalizedType = result.type?.toLowerCase() ?? "";
  const formatLabel = SUPPORTED_IMAGE_FORMAT_LABELS[normalizedType];
  if (!formatLabel) {
    throw new Error(
      `文件 "${filename}" 实际图像格式不受支持，仅支持 PNG / JPEG / WebP / GIF`
    );
  }

  const rawW = result.width ?? 0;
  const rawH = result.height ?? 0;
  const isRotated =
    typeof result.orientation === "number" && result.orientation >= 5;
  const width = isRotated ? rawH : rawW;
  const height = isRotated ? rawW : rawH;

  return {
    extractedText: null,
    metaLabel:
      width > 0 && height > 0
        ? `${formatLabel} · ${width}×${height}`
        : `${formatLabel} 图片`,
  };
}

function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

async function parsePdfBytes(bytes: Uint8Array): Promise<ParsedAttachmentResult> {
  const { extractText } = await import("unpdf");
  // 复制一份独立 Uint8Array，避免底层 PDF.js Worker transfer 后原 buffer 失效；
  // unpdf v3 extractText(Uint8Array) 内部通过 withDocument 自动创建并销毁 PDFDocumentProxy
  const pdfCopy = new Uint8Array(bytes.byteLength);
  pdfCopy.set(bytes);

  const extracted = await extractText(pdfCopy, { mergePages: false });
  const totalPages = extracted.totalPages || extracted.text.length || 0;
  const sections: string[] = [];

  for (let i = 0; i < extracted.text.length; i += 1) {
    const pageContent = normalizeExtractedText(extracted.text[i] ?? "");
    if (pageContent) {
      sections.push(`[第 ${i + 1} 页]\n${pageContent}`);
    }
  }

  const fullText = sections.join("\n\n");
  const nonSpaceCount = fullText.replace(/\s+/g, "").length;
  const warning =
    nonSpaceCount < 20
      ? "该 PDF 未检测到可提取文本层（可能为纯扫描图片件），建议截图关键页面上传以便使用多模态视觉解析。"
      : undefined;

  return {
    extractedText: fullText || "（PDF 未提取到文本层内容）",
    metaLabel: totalPages > 0 ? `PDF · ${totalPages} 页` : "PDF 文档",
    warning,
  };
}

async function parseDocxBytes(
  bytes: Uint8Array
): Promise<ParsedAttachmentResult> {
  const mammoth = await import("mammoth");
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const res = await mammoth.extractRawText({ buffer });
  const text = normalizeExtractedText(res.value ?? "");
  const charCount = text.replace(/\s+/g, "").length;

  return {
    extractedText: text || "（Word 文档未提取到正文文字）",
    metaLabel: charCount > 0 ? `Word · ${charCount} 字` : "Word 文档",
    ...(charCount === 0
      ? { warning: "该 Word 文档中未检测到可提取文字（可能仅包含嵌入图片）。" }
      : {}),
  };
}

async function parseSpreadsheetBytes(
  bytes: Uint8Array
): Promise<ParsedAttachmentResult> {
  const XLSX = await import("@e965/xlsx");
  const workbook = XLSX.read(bytes, {
    type: "array",
    cellDates: true,
  });

  const sheetBlocks: string[] = [];
  let totalNonEmptyRows = 0;

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: false,
      defval: "",
      blankrows: false,
    });

    if (matrix.length === 0) continue;

    const formattedRows: string[] = [];
    for (const row of matrix) {
      if (!Array.isArray(row)) continue;
      const cells = row.map((cell) =>
        String(cell ?? "")
          .replace(/\r?\n/g, " ")
          .replace(/\t/g, " ")
          .trim()
      );
      // 裁剪右侧尾部连续空单元格，节省上下文 Token
      let lastNonEmpty = cells.length - 1;
      while (lastNonEmpty >= 0 && cells[lastNonEmpty] === "") {
        lastNonEmpty -= 1;
      }
      if (lastNonEmpty < 0) continue;
      formattedRows.push(cells.slice(0, lastNonEmpty + 1).join("\t"));
    }

    if (formattedRows.length === 0) continue;
    totalNonEmptyRows += formattedRows.length;
    sheetBlocks.push(
      `### 工作表: ${sheetName}（有效行数: ${formattedRows.length}）\n${formattedRows.join("\n")}`
    );
  }

  const fullText = sheetBlocks.join("\n\n");
  const sheetCount = workbook.SheetNames.length;

  return {
    extractedText: fullText || "（Excel 工作簿为空）",
    metaLabel: `Excel · ${sheetCount} 个工作表 · ${totalNonEmptyRows} 行`,
  };
}

function parsePlainTextBytes(
  bytes: Uint8Array,
  filename: string
): ParsedAttachmentResult {
  // 检查前 8KB 是否包含 NUL 二进制字节，拦截伪造文本扩展名的可执行/二进制文件
  const inspectLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < inspectLen; i += 1) {
    if (bytes[i] === 0x00) {
      throw new Error(
        `文件 "${filename}" 包含二进制数据，无法按纯文本或代码格式解析`
      );
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const raw = decoder.decode(bytes);
  const cleaned = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lineCount = cleaned ? cleaned.split("\n").length : 0;
  const ext = getFileExtensionLower(filename).replace(/^\./, "").toUpperCase();

  return {
    extractedText: cleaned,
    metaLabel: `${ext || "TXT"} · ${lineCount} 行`,
  };
}

export async function parseAttachmentBytes(params: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  category: AttachmentCategory;
}): Promise<ParsedAttachmentResult> {
  const { bytes, filename, mimeType, category } = params;

  if (category === "image") {
    return parseImageBytes(bytes, filename);
  }

  if (category === "document") {
    const ext = getFileExtensionLower(filename);
    if (ext === ".pdf" || mimeType === "application/pdf") {
      return parsePdfBytes(bytes);
    }
    return parseDocxBytes(bytes);
  }

  if (category === "spreadsheet") {
    return parseSpreadsheetBytes(bytes);
  }

  return parsePlainTextBytes(bytes, filename);
}
