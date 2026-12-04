import mammoth from 'mammoth';
import { extractText } from 'unpdf';

export interface ParsedDocumentResult {
  fileName: string;
  extension: string;
  charCount: number;
  truncated: boolean;
  text: string;
}

const MAX_CONTEXT_CHARS = 24000;

function cleanText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export async function parseUploadedDocument(
  fileName: string,
  buffer: Buffer,
): Promise<ParsedDocumentResult> {
  const lower = fileName.toLowerCase();
  let rawText = '';

  if (lower.endsWith('.docx')) {
    const result = await mammoth.extractRawText({ buffer });
    rawText = result.value || '';
  } else if (lower.endsWith('.pdf')) {
    const uint8 = new Uint8Array(buffer);
    const { text } = await extractText(uint8, { mergePages: true });
    rawText = Array.isArray(text) ? text.join('\n\n') : String(text || '');
  } else if (
    lower.endsWith('.md') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.csv') ||
    lower.endsWith('.json')
  ) {
    rawText = buffer.toString('utf-8');
  } else {
    throw new Error('目前支持 .docx、.pdf、.md、.txt 格式文档解析');
  }

  const cleaned = cleanText(rawText);
  if (!cleaned) {
    throw new Error('未能从该文档中提取到有效文字（如果是纯扫描版 PDF，建议复制文字粘贴或转为 Word）');
  }

  const truncated = cleaned.length > MAX_CONTEXT_CHARS;
  const finalText = truncated
    ? `${cleaned.slice(0, MAX_CONTEXT_CHARS)}\n\n[注：原文较长，已自动截取前 ${MAX_CONTEXT_CHARS} 字核心内容]`
    : cleaned;

  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '.txt';

  return {
    fileName,
    extension: ext,
    charCount: cleaned.length,
    truncated,
    text: finalText,
  };
}
