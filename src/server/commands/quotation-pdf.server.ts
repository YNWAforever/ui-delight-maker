import { PDFDocument, StandardFonts, rgb, type PDFPage, type PDFFont } from "pdf-lib";
import { QUOTE_BUSINESS_UNIT_NAMES, type QuoteBusinessUnit } from "@/lib/quote-business-units";
import wordmark from "@/assets/brand/fimmick-wordmark.png?inline";

export type OfficialDocument = {
  number: string;
  company: string;
  title: string;
  unit: QuoteBusinessUnit;
  currency: string;
  total: number;
  validDays: number;
  validity?: string;
  payment: string;
  terms?: string;
  included?: string;
  rights: string;
  exclusions: string;
  lines: { service: string; description: string; qty: number; rate: number; total: number }[];
};
const ink = rgb(0.085, 0.15, 0.22),
  muted = rgb(0.29, 0.36, 0.43),
  accent = rgb(0, 0.36, 0.32),
  rule = rgb(0.81, 0.86, 0.87),
  paper = rgb(0.93, 0.97, 0.96);
const money = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plain = (s: string) => s.replace(/\s+/gu, " ").trim();
export async function renderOfficialPdf(
  d: OfficialDocument,
  issued?: { version: number; at: string },
) {
  const doc = await PDFDocument.create();
  const stamp = issued
    ? `UAT   /   ISSUED v${issued.version}   /   TEST ONLY`
    : "UAT   /   UNISSUED";
  const issueDate = issued
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Singapore",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(new Date(issued.at))
    : null;
  doc.setTitle(
    "Quotation " +
      d.number +
      (issued ? ` - UAT issued v${issued.version} - Test only` : " - UAT unissued"),
  );
  doc.setAuthor(QUOTE_BUSINESS_UNIT_NAMES[d.unit]);
  const regular = await doc.embedFont(StandardFonts.Helvetica),
    bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const logo =
    d.unit === "fimmick" && wordmark.startsWith("data:image/png")
      ? await doc.embedPng(wordmark)
      : null;
  let page: PDFPage,
    y = 0;
  const text = (s: string, x: number, at: number, size = 10, font = regular, color = ink) =>
    page.drawText(s, { x, y: at, font, size, color });
  const right = (s: string, x: number, at: number, font = regular, size = 10, color = ink) =>
    text(s, x - font.widthOfTextAtSize(s, size), at, size, font, color);
  const line = (at: number) =>
    page.drawLine({
      start: { x: 42, y: at },
      end: { x: 553, y: at },
      thickness: 0.65,
      color: rule,
    });
  const wrap = (s: string, width: number, font: PDFFont = regular, size = 10) => {
    const out: string[] = [];
    let l = "";
    for (const word of plain(s).split(" ")) {
      if (l && font.widthOfTextAtSize(l + " " + word, size) > width) {
        out.push(l);
        l = "";
      }
      if (l) l += " ";
      for (const ch of word) {
        if (font.widthOfTextAtSize(l + ch, size) > width) {
          out.push(l);
          l = "";
        }
        l += ch;
      }
    }
    if (l) out.push(l);
    return out;
  };
  const start = () => {
    page = doc.addPage([595.28, 841.89]);
    page.drawRectangle({ x: 0, y: 835, width: 595.28, height: 7, color: accent });
    if (logo) {
      const s = logo.scaleToFit(125, 34);
      page.drawImage(logo, { x: 42, y: 771, width: s.width, height: s.height });
    } else text(QUOTE_BUSINESS_UNIT_NAMES[d.unit], 42, 785, 18, bold, accent);
    right("QUOTATION", 553, 788, bold, 19);
    right(d.number, 553, 768, bold, 11, accent);
    line(748);
    text(stamp, 42, 727, 10, bold, accent);
    right(
      issueDate ? "Issued " + issueDate : "For internal review only",
      553,
      727,
      regular,
      10,
      muted,
    );
    y = 697;
  };
  const room = (height: number) => {
    if (y - height < 70) start();
  };
  const paragraph = (content: string, size = 10, font = regular, color = ink) => {
    for (const l of wrap(content, 508, font, size)) {
      room(size + 6);
      text(l, 42, y, size, font, color);
      y -= size + 5;
    }
  };
  const tableHead = () => {
    page.drawRectangle({ x: 42, y: y - 9, width: 511, height: 27, color: paper });
    text("Service", 51, y, 10, bold, accent);
    right("Qty", 350, y, bold, 10, accent);
    right("Net unit price", 442, y, bold, 10, accent);
    right("Amount", 544, y, bold, 10, accent);
    y -= 29;
  };
  start();
  text("PREPARED FOR", 42, y, 9, bold, muted);
  y -= 21;
  paragraph(d.company, 16, bold);
  y -= 4;
  paragraph(d.title, 12, regular, muted);
  y -= 18;
  room(90);
  tableHead();
  for (const l of d.lines) {
    const name = wrap(l.service, 257, bold, 10),
      desc = wrap(l.description, 257, regular, 9);
    const height = name.length * 14 + desc.length * 13 + 19;
    if (y - height < 72) {
      start();
      tableHead();
    }
    right(String(l.qty), 350, y);
    right(money(l.rate), 442, y);
    right(money(l.total), 544, y, bold);
    for (const s of name) {
      text(s, 51, y, 10, bold);
      y -= 14;
    }
    for (const s of desc) {
      text(s, 51, y, 9, regular, muted);
      y -= 13;
    }
    line(y - 1);
    y -= 19;
  }
  room(65);
  y -= 6;
  text("Total", 42, y, 14, bold);
  right(d.currency + " " + money(d.total), 551, y, bold, 17, accent);
  y -= 29;
  for (const [label, value] of [
    ["Payment terms", d.payment],
    ["Included services", d.included ?? ""],
    ["Usage rights", d.rights],
    ["Exclusions", d.exclusions],
    ["Terms and conditions", d.terms ?? ""],
    ["Validity", d.validity ?? d.validDays + " days from authorized issuance"],
  ]) {
    if (!value) continue;
    room(42);
    text(label, 42, y, 10, bold, accent);
    y -= 15;
    paragraph(value);
    y -= 9;
  }
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    page = p;
    line(51);
    text(stamp + "     " + d.number, 42, 32, 9, bold, muted);
    right(i + 1 + " / " + pages.length, 553, 32, regular, 9, muted);
  });
  return Buffer.from(await doc.save());
}
