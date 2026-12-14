/**
 * A tiny PDF writer for simple documents (invoices): one or more A4 pages of text, lines and filled
 * boxes in the built-in Helvetica fonts. No fonts are embedded, so text is limited to Windows-1252
 * (Latin) characters; anything else is replaced (₹ becomes "Rs.", other characters "?").
 */

/** Helvetica and Helvetica-Bold advance widths (1/1000 em) for characters 32 to 126, from the Adobe AFM files. */
const WIDTHS: Record<"regular" | "bold", number[]> = {
  regular: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
  bold: [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ],
};

/** Windows-1252 bytes for the few characters outside Latin-1 that invoices use. */
const CP1252: Record<string, number> = { "€": 0x80, "‚": 0x82, "„": 0x84, "…": 0x85, "•": 0x95, "–": 0x96, "—": 0x97, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "™": 0x99 };

/** Makes text safe for the built-in fonts. */
export function pdfSafe(s: string) {
  return s
    .replace(/₹\s?/g, "Rs. ")
    .replace(/[  ]/g, " ")
    .normalize("NFC")
    .replace(/[^\x20-\x7e¡-ÿ€‚„…•–—‘’“”™]/g, "?");
}

const width = (s: string, size: number, bold = false) => {
  const w = WIDTHS[bold ? "bold" : "regular"];
  let total = 0;
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    total += c >= 32 && c <= 126 ? w[c - 32]! : 556;
  }
  return (total * size) / 1000;
};

function encode(s: string) {
  const bytes: number[] = [];
  for (const ch of pdfSafe(s)) {
    const b = CP1252[ch] ?? ch.charCodeAt(0);
    // Escape the string delimiters and the escape character.
    if (b === 0x28 || b === 0x29 || b === 0x5c) bytes.push(0x5c);
    bytes.push(b);
  }
  return Buffer.from(bytes).toString("latin1");
}

const n = (x: number) => (Math.round(x * 100) / 100).toString();

export interface TextOpts {
  size?: number;
  bold?: boolean;
  /** Grey 0 (black) to 1 (white). */
  gray?: number;
  align?: "left" | "right" | "center";
}

/** One A4 page; y is measured from the top, in points. */
export class PdfPage {
  readonly width = 595.28;
  readonly height = 841.89;
  private ops: string[] = [];

  text(x: number, y: number, s: string, o: TextOpts = {}) {
    const size = o.size ?? 10;
    const safe = pdfSafe(s);
    const w = width(safe, size, o.bold);
    const left = o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    this.ops.push(`BT /${o.bold ? "F2" : "F1"} ${n(size)} Tf ${n(o.gray ?? 0)} g ${n(left)} ${n(this.height - y)} Td (${encode(safe)}) Tj ET`);
    return w;
  }

  /** Wraps text to maxWidth and returns the y below the last line. */
  paragraph(x: number, y: number, s: string, maxWidth: number, o: TextOpts & { leading?: number } = {}) {
    const size = o.size ?? 10;
    const leading = o.leading ?? size * 1.35;
    for (const line of wrap(pdfSafe(s), maxWidth, size, o.bold)) {
      this.text(x, y, line, o);
      y += leading;
    }
    return y;
  }

  line(x1: number, y1: number, x2: number, y2: number, o: { gray?: number; width?: number } = {}) {
    this.ops.push(`${n(o.gray ?? 0.8)} G ${n(o.width ?? 0.75)} w ${n(x1)} ${n(this.height - y1)} m ${n(x2)} ${n(this.height - y2)} l S`);
  }

  rect(x: number, y: number, w: number, h: number, o: { fill: number }) {
    this.ops.push(`${n(o.fill)} g ${n(x)} ${n(this.height - y - h)} ${n(w)} ${n(h)} re f`);
  }

  content() {
    return this.ops.join("\n");
  }
}

export function wrap(s: string, maxWidth: number, size: number, bold = false) {
  const lines: string[] = [];
  for (const para of s.split("\n")) {
    let cur = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = cur ? `${cur} ${word}` : word;
      if (width(next, size, bold) <= maxWidth || !cur) cur = next;
      else {
        lines.push(cur);
        cur = word;
      }
    }
    lines.push(cur);
  }
  return lines;
}

/** Assembles pages into a PDF file. */
export function renderPdf(pages: PdfPage[], info: { title: string; author?: string }) {
  const objects: string[] = [];
  // push returns the new length, which is the 1-based object number.
  const add = (body: string) => objects.push(body);
  const catalog = add("");
  const pagesObj = add("");
  const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  for (const p of pages) {
    const stream = p.content();
    const contents = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${n(p.width)} ${n(p.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${contents} 0 R >>`));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const infoObj = add(`<< /Title (${encode(info.title)})${info.author ? ` /Author (${encode(info.author)})` : ""} /Producer (Pebblo) >>`);

  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
