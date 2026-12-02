import { Injectable, Logger } from '@nestjs/common';
import mammoth from 'mammoth';
// pdf-parse 无完善 ESM 类型时用 require 风格导入
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse') as (
  data: Buffer,
) => Promise<{ text: string }>;

export interface ParsedChunkDraft {
  headingPath: string[];
  text: string;
  order: number;
}

@Injectable()
export class KnowledgeParseService {
  private readonly logger = new Logger(KnowledgeParseService.name);

  async extractText(
    buffer: Buffer,
    mime: string,
    filename: string,
  ): Promise<string> {
    const lower = filename.toLowerCase();
    if (
      mime.includes('markdown') ||
      mime === 'text/plain' ||
      lower.endsWith('.md') ||
      lower.endsWith('.txt')
    ) {
      return buffer.toString('utf8');
    }
    if (
      mime.includes('wordprocessingml') ||
      mime.includes('msword') ||
      lower.endsWith('.docx')
    ) {
      const result = await mammoth.extractRawText({ buffer });
      return result.value || '';
    }
    if (mime.includes('pdf') || lower.endsWith('.pdf')) {
      const result = await pdfParse(buffer);
      return result.text || '';
    }
    // 兜底当纯文本
    this.logger.warn(`未识别类型 ${mime} / ${filename}，按 utf8 文本解析`);
    return buffer.toString('utf8');
  }

  /** 按标题与字数切块（约 3k 字） */
  chunkText(fullText: string, maxChars = 3000): ParsedChunkDraft[] {
    const normalized = fullText.replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];

    const sections = splitByHeadings(normalized);
    const chunks: ParsedChunkDraft[] = [];
    let order = 0;

    for (const section of sections) {
      if (section.text.length <= maxChars) {
        chunks.push({
          headingPath: section.headingPath,
          text: section.text,
          order: order++,
        });
        continue;
      }
      for (const piece of splitBySize(section.text, maxChars)) {
        chunks.push({
          headingPath: section.headingPath,
          text: piece,
          order: order++,
        });
      }
    }
    return chunks;
  }
}

interface Section {
  headingPath: string[];
  text: string;
}

function splitByHeadings(text: string): Section[] {
  const lines = text.split('\n');
  const sections: Section[] = [];
  let path: string[] = [];
  let buf: string[] = [];

  function flush() {
    const body = buf.join('\n').trim();
    if (!body) return;
    sections.push({ headingPath: [...path], text: body });
    buf = [];
  }

  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+)$/.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      const title = m[2].trim();
      path = path.slice(0, level - 1);
      path[level - 1] = title;
      path = path.filter(Boolean);
      continue;
    }
    buf.push(line);
  }
  flush();
  if (sections.length === 0 && text.trim()) {
    sections.push({ headingPath: [], text: text.trim() });
  }
  return sections;
}

function splitBySize(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < text.length) {
    parts.push(text.slice(i, i + maxChars));
    i += maxChars;
  }
  return parts;
}
