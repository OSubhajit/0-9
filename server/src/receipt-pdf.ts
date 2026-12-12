// Minimal printable PDF receipt writer (no new dependency). QR code is
// drawn as vector rectangles from the qrcode module matrix, so it stays
// sharp on screen and paper. Text is plain ASCII-safe Helvetica.
import QRCode from "qrcode";

export interface ReceiptPdfData {
  receiptId: string;
  playerName: string;
  playerMaskedId: string;
  amount: number;
  createdAt: number;
  statusLabel: string;
  qrPayload: string;
}

function esc(s: string): string {
  return s.replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
function ist(ms: number): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: true,
  }).format(new Date(ms)) + " IST";
}

export function buildReceiptPdf(data: ReceiptPdfData): Buffer {
  const qr = QRCode.create(data.qrPayload, { errorCorrectionLevel: "M" });
  const modules = qr.modules;
  const size = modules.size;
  const qrX = 165, qrY = 300, qrSize = 260;
  const cell = qrSize / size;
  let content = "";
  const text = (x: number, y: number, fontSize: number, bold: boolean, s: string) => {
    content += `BT /${bold ? "F2" : "F1"} ${fontSize} Tf ${x} ${y} Td (${esc(s)}) Tj ET\n`;
  };
  content += "0.08 0.16 0.42 rg 0 742 595 100 re f\n"; // navy header band
  content += "1 1 1 rg\n";
  text(48, 792, 26, true, "ENDING WORLD");
  text(48, 766, 13, false, "Virtual Game Currency Collection Receipt");
  content += "0 0 0 rg\n";
  text(48, 716, 12, true, "Not a Cash or Bank Withdrawal");
  text(48, 694, 11, false, `Receipt ID: ${data.receiptId}`);
  text(48, 674, 11, false, `Player: ${data.playerName} (${data.playerMaskedId})`);
  text(48, 654, 11, false, `Amount: ${data.amount} virtual game currency`);
  text(48, 634, 11, false, `Date and time: ${ist(data.createdAt)}`);
  text(48, 614, 11, false, `Status: ${data.statusLabel}`);
  // QR modules
  content += "0 0 0 rg\n";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules.get(r, c)) {
        const x = (qrX + c * cell).toFixed(2);
        const y = (qrY + (size - 1 - r) * cell).toFixed(2);
        content += `${x} ${y} ${cell.toFixed(2)} ${cell.toFixed(2)} re f\n`;
      }
    }
  }
  text(48, 268, 11, true, "Present this QR code to the game administrator.");
  text(48, 248, 10, false, "The administrator scans it and confirms collection of the");
  text(48, 232, 10, false, "virtual game currency into the internal admin treasury.");
  text(48, 212, 10, false, "This receipt has no cash, bank, or payout value. Keep it private:");
  text(48, 196, 10, false, "anyone holding this QR code can present it for collection.");
  text(48, 168, 9, false, "Downloading the receipt again replaces this QR code; older copies stop working.");

  const objects: string[] = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`);
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}
