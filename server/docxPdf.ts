import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun as DocxTextRun,
} from 'docx';
import mammoth from 'mammoth';
import PDFDocument from 'pdfkit';
import { newId } from './crypto.ts';
import type { BlockType, DocumentClause, TextRun } from './types.ts';

function runsToDocxChildren(runs: TextRun[], fallbackText: string): DocxTextRun[] {
  const sourceRuns = runs && runs.length > 0 ? runs : [{ text: fallbackText }];
  return sourceRuns.map(
    (r) =>
      new DocxTextRun({
        text: r.text,
        bold: Boolean(r.bold),
        italics: Boolean(r.italic),
        font: {
          ascii: 'Noto Sans Devanagari',
          hAnsi: 'Noto Sans Devanagari',
          cs: 'Noto Sans Devanagari',
        },
        size: 22,
      })
  );
}

/**
 * Exports structured clauses into a real OOXML .docx buffer preserving headings,
 * bullet lists, numbered lists, bold, italic, and Hindi Devanagari Unicode text.
 */
export async function generateDocxBuffer(
  title: string,
  clauses: DocumentClause[]
): Promise<{ buffer: Buffer; warnings: string[] }> {
  const children: Paragraph[] = [];
  const warnings: string[] = [];

  for (const clause of clauses) {
    const textRuns = runsToDocxChildren(clause.runs, clause.text);

    if (clause.type === 'heading1') {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          children: textRuns,
          spacing: { before: 240, after: 120 },
        })
      );
    } else if (clause.type === 'heading2') {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          children: textRuns,
          spacing: { before: 200, after: 100 },
        })
      );
    } else if (clause.type === 'heading3') {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_3,
          children: textRuns,
          spacing: { before: 160, after: 80 },
        })
      );
    } else if (clause.type === 'bullet') {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          children: textRuns,
          spacing: { after: 80 },
        })
      );
    } else if (clause.type === 'numbered') {
      children.push(
        new Paragraph({
          numbering: { reference: 'vaidh-numbering', level: 0 },
          children: textRuns,
          spacing: { after: 80 },
        })
      );
    } else {
      children.push(
        new Paragraph({
          children: textRuns,
          spacing: { after: 120 },
        })
      );
    }
  }

  const doc = new Document({
    title,
    numbering: {
      config: [
        {
          reference: 'vaidh-numbering',
          levels: [
            {
              level: 0,
              format: 'decimal',
              text: '%1.',
              alignment: 'left',
              style: { paragraph: { indent: { left: 720, hanging: 360 } } },
            },
          ],
        },
      ],
    },
    sections: [{ children }],
  });

  const buffer = await Packer.toBuffer(doc);
  return { buffer, warnings };
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function parseInlineRuns(htmlFragment: string): TextRun[] {
  const runs: TextRun[] = [];
  let bold = false;
  let italic = false;
  const tokenRegex = /(<\/?(?:strong|b|em|i)\b[^>]*>|[^<]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(htmlFragment)) !== null) {
    const token = match[0];
    const lower = token.toLowerCase();
    if (lower.startsWith('<strong') || lower === '<b>') {
      bold = true;
    } else if (lower === '</strong>' || lower === '</b>') {
      bold = false;
    } else if (lower.startsWith('<em') || lower === '<i>') {
      italic = true;
    } else if (lower === '</em>' || lower === '</i>') {
      italic = false;
    } else if (!token.startsWith('<')) {
      const decoded = decodeHtmlEntities(token);
      if (decoded.length > 0) {
        runs.push({
          text: decoded,
          ...(bold ? { bold: true } : {}),
          ...(italic ? { italic: true } : {}),
        });
      }
    }
  }
  return runs.length > 0 ? runs : [{ text: decodeHtmlEntities(htmlFragment.replace(/<[^>]+>/g, '')) }];
}

/**
 * Safely imports a .docx buffer via mammoth's HTML output into structured clause blocks
 * (never rendered with dangerouslySetInnerHTML). Preserves headings, bullet lists,
 * numbered lists, bold, italic, and Hindi Unicode text, and surfaces any import limitations.
 */
export async function importDocxBuffer(buffer: Buffer): Promise<{
  clauses: DocumentClause[];
  plainText: string;
  warnings: string[];
}> {
  const result = await mammoth.convertToHtml({ buffer });
  const html = result.value;
  const warnings: string[] = result.messages
    .filter((m) => m.type === 'warning')
    .map((m) => m.message);

  const clauses: DocumentClause[] = [];
  let inList: 'ul' | 'ol' | null = null;
  let clauseCounter = 0;

  const pushClause = (type: BlockType, innerHtml: string) => {
    const runs = parseInlineRuns(innerHtml);
    const text = runs.map((r) => r.text).join('').trim();
    if (!text) return;
    clauseCounter += 1;
    const isHeading = type === 'heading1' || type === 'heading2' || type === 'heading3';
    const label = isHeading
      ? text.slice(0, 40)
      : type === 'bullet'
      ? `Bullet ${clauseCounter}`
      : type === 'numbered'
      ? `Item ${clauseCounter}`
      : `Clause ${clauseCounter}`;
    clauses.push({
      clauseId: newId('cl'),
      label,
      type,
      runs,
      text,
      orderIndex: clauses.length,
      version: 1,
    });
  };

  // Tokenize top-level tags from mammoth's clean semantic HTML output
  const blockRegex = /(<\/?(?:ul|ol)\b[^>]*>|<(h1|h2|h3|p|li)\b[^>]*>[\s\S]*?<\/\2>)/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRegex.exec(html)) !== null) {
    const chunk = m[0];
    const lower = chunk.toLowerCase();
    if (lower.startsWith('<ul')) {
      inList = 'ul';
    } else if (lower.startsWith('</ul') || lower.startsWith('</ol')) {
      inList = null;
    } else if (lower.startsWith('<ol')) {
      inList = 'ol';
    } else {
      const tagMatch = /^<(h1|h2|h3|p|li)\b[^>]*>([\s\S]*?)<\/\1>$/i.exec(chunk);
      if (!tagMatch) continue;
      const tag = tagMatch[1].toLowerCase();
      const inner = tagMatch[2];
      if (tag === 'h1') pushClause('heading1', inner);
      else if (tag === 'h2') pushClause('heading2', inner);
      else if (tag === 'h3') pushClause('heading3', inner);
      else if (tag === 'li') pushClause(inList === 'ol' ? 'numbered' : 'bullet', inner);
      else pushClause('paragraph', inner);
    }
  }

  if (clauses.length === 0) {
    const raw = await mammoth.extractRawText({ buffer });
    const lines = raw.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    lines.forEach((line, idx) => {
      clauses.push({
        clauseId: newId('cl'),
        label: `Clause ${idx + 1}`,
        type: 'paragraph',
        runs: [{ text: line }],
        text: line,
        orderIndex: idx,
        version: 1,
      });
    });
    if (lines.length === 0) {
      warnings.push('No readable paragraphs found in DOCX file.');
    }
  }

  warnings.push('Fonts, margins, headers/footers, and page breaks may differ after round-trip export.');

  return {
    clauses,
    plainText: clauses.map((c) => c.text).join('\n\n'),
    warnings,
  };
}

/**
 * Generates a real valid PDF buffer using pdfkit for seeded supporting legal papers.
 */
export function generatePdfBuffer(title: string, subtitle: string, lines: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 54, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).fillColor('#8B1E24').text(title);
    doc.moveDown(0.3);
    doc.fontSize(10).fillColor('#4B5563').text(subtitle);
    doc.moveDown(0.8);
    doc.moveTo(54, doc.y).lineTo(541, doc.y).strokeColor('#E2E6EA').stroke();
    doc.moveDown(0.8);

    for (const line of lines) {
      if (line.startsWith('## ')) {
        doc.moveDown(0.5);
        doc.fontSize(12).fillColor('#111827').text(line.slice(3));
        doc.moveDown(0.25);
      } else {
        doc.fontSize(10.5).fillColor('#1F2937').text(line, { lineGap: 4 });
        doc.moveDown(0.45);
      }
    }

    doc.end();
  });
}

export interface ExtractedDetail {
  fieldKey: 'effective_date' | 'liability_cap' | 'notice_period';
  fieldLabel: string;
  extractedValue: string;
  excerpt: string;
  clauseId: string | null;
  clauseLabel: string | null;
  isUnknown: boolean;
}

/**
 * Deterministically extracts Effective Date, Liability Cap, and Notice Period
 * from clauses or plain text. Explicitly marks missing notice period as UNKNOWN
 * (never defaults to "0 days").
 */
export function extractLegalReviewDetails(
  clauses: Array<{ clauseId?: string | null; label?: string | null; text: string }>
): ExtractedDetail[] {
  const details: ExtractedDetail[] = [];

  // 1. Effective Date
  let effFound: ExtractedDetail | null = null;
  for (const c of clauses) {
    const m = /(?:proposed\s+)?effective\s+date[:\s]+(?:is\s+)?([0-9]{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+[0-9]{4}(?:\s*\(proposed\))?)/i.exec(c.text);
    if (m) {
      effFound = {
        fieldKey: 'effective_date',
        fieldLabel: 'Effective date',
        extractedValue: m[1].trim(),
        excerpt: c.text.slice(0, 220),
        clauseId: c.clauseId ?? null,
        clauseLabel: c.label ?? null,
        isUnknown: false,
      };
      break;
    }
  }
  if (effFound) details.push(effFound);

  // 2. Liability Cap
  let capFound: ExtractedDetail | null = null;
  for (const c of clauses) {
    const m = /(?:proposed\s+)?liability\s+(?:cap|limit)[^.\n]{0,40}?(INR\s+[0-9,]+(?:\s*\(proposed\))?)/i.exec(c.text);
    if (m) {
      capFound = {
        fieldKey: 'liability_cap',
        fieldLabel: 'Liability cap',
        extractedValue: m[1].trim(),
        excerpt: c.text.slice(0, 220),
        clauseId: c.clauseId ?? null,
        clauseLabel: c.label ?? null,
        isUnknown: false,
      };
      break;
    }
  }
  if (capFound) details.push(capFound);

  // 3. Notice Period (CRITICAL: never default missing value to 0 days!)
  let noticeFound: ExtractedDetail | null = null;
  for (const c of clauses) {
    if (/no\s+notice\s+period\s+has\s+been\s+agreed/i.test(c.text)) {
      noticeFound = {
        fieldKey: 'notice_period',
        fieldLabel: 'Notice period',
        extractedValue: 'Unknown — not agreed',
        excerpt: c.text.slice(0, 220),
        clauseId: c.clauseId ?? null,
        clauseLabel: c.label ?? null,
        isUnknown: true,
      };
      break;
    }
    const m = /notice\s+period[^.\n]{0,45}?([0-9]+\s*days?)/i.exec(c.text);
    if (m) {
      noticeFound = {
        fieldKey: 'notice_period',
        fieldLabel: 'Notice period',
        extractedValue: m[1].trim(),
        excerpt: c.text.slice(0, 220),
        clauseId: c.clauseId ?? null,
        clauseLabel: c.label ?? null,
        isUnknown: false,
      };
      break;
    }
  }
  if (!noticeFound) {
    noticeFound = {
      fieldKey: 'notice_period',
      fieldLabel: 'Notice period',
      extractedValue: 'Unknown — no notice clause',
      excerpt: 'No notice period clause appears in this document version.',
      clauseId: null,
      clauseLabel: null,
      isUnknown: true,
    };
  }
  details.push(noticeFound);

  return details;
}
