/**
 * Facture PDF + partage WhatsApp.
 *
 * WhatsApp ne permet pas de joindre un PDF avec un simple lien wa.me : sur
 * mobile, on privilégie le partage natif du fichier; ailleurs, on télécharge
 * le PDF puis on ouvre le chat WhatsApp prérempli pour que le vendeur joigne
 * le fichier téléchargé.
 */
import { jsPDF } from "jspdf";

export interface InvoiceLine {
  name: string;
  qty: number;
  unitPriceMinor: number;
}

export interface InvoiceData {
  orgName: string;
  branchName: string;
  branchPhone?: string | null;
  customerName: string;
  customerPhone?: string | null;
  sellerName: string;
  currency: "USD" | "CDF";
  paymentMethod: string;
  lines: InvoiceLine[];
  totalMinor: number;
  /** Remise en minor units (0 = aucune). */
  discountMinor?: number;
  saleId?: string;
  dateLabel: string;
  logoDataUrl?: string | null;
  signatureDataUrl?: string | null;
  brandColor?: string | null;
}

const PAYMENT_LABELS: Record<string, string> = {
  cash: "Payé en espèces",
  card: "Payé par carte / mobile money",
  credit: "Vente à crédit — solde à régler",
  transfer: "Payé par virement",
};

function formatMoney(minor: number, currency: "USD" | "CDF"): string {
  return `${new Intl.NumberFormat("fr-FR").format(minor)} ${currency}`;
}

function hexColor(hex: string | null | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return fallback;
  const value = hex.length === 4
    ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
    : hex;
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as [number, number, number];
}

async function rasterizeImage(dataUrl: string | null | undefined): Promise<string | null | undefined> {
  if (!dataUrl || /^data:image\/(png|jpeg|jpg);base64,/i.test(dataUrl) || typeof Image === "undefined") return dataUrl;
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const scale = Math.min(1, 600 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext("2d");
        if (!context) return resolve(dataUrl);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(dataUrl);
      }
    };
    image.onerror = () => resolve(dataUrl);
    image.src = dataUrl;
  });
}

function addImageIfSupported(doc: jsPDF, dataUrl: string | null | undefined, x: number, y: number, w: number, h: number) {
  if (!dataUrl) return;
  const match = /^data:image\/(png|jpeg|jpg);base64,/i.exec(dataUrl);
  if (!match) return;
  try {
    doc.addImage(dataUrl, match[1]!.toLowerCase() === "png" ? "PNG" : "JPEG", x, y, w, h, undefined, "FAST");
  } catch {
    // Un logo endommagé ou incompatible ne doit jamais empêcher la vente.
  }
}

/** Construit une facture A4 claire, paginée et personnalisée pour la boutique. */
export async function buildInvoicePdf(data: InvoiceData): Promise<Blob> {
  const [logoDataUrl, signatureDataUrl] = await Promise.all([
    rasterizeImage(data.logoDataUrl),
    rasterizeImage(data.signatureDataUrl),
  ]);
  const invoice = { ...data, logoDataUrl, signatureDataUrl };
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 42;
  const right = pageW - margin;
  const accent = hexColor(data.brandColor, [37, 99, 235]);
  const ink: [number, number, number] = [24, 35, 55];
  const muted: [number, number, number] = [102, 115, 134];
  const pale: [number, number, number] = [242, 246, 252];
  let cursor = 0;

  const drawTableHead = (y: number) => {
    doc.setFillColor(...pale);
    doc.roundedRect(margin, y - 17, pageW - margin * 2, 29, 6, 6, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    doc.setTextColor(...muted);
    doc.text("ARTICLE", margin + 12, y);
    doc.text("QTÉ", 341, y, { align: "right" });
    doc.text("PRIX UNIT. ", 435, y, { align: "right" });
    doc.text("TOTAL", right - 10, y, { align: "right" });
    doc.setTextColor(...ink);
  };

  const drawHeader = (continued = false) => {
    doc.setFillColor(...ink);
    doc.roundedRect(margin, 34, pageW - margin * 2, continued ? 68 : 116, 12, 12, "F");
    doc.setFillColor(...accent);
    doc.roundedRect(margin, 34, 7, continued ? 68 : 116, 3, 3, "F");
    if (!continued) {
      if (invoice.logoDataUrl) {
        doc.setFillColor(255, 255, 255);
        doc.roundedRect(margin + 16, 47, 62, 62, 8, 8, "F");
        addImageIfSupported(doc, invoice.logoDataUrl, margin + 21, 52, 52, 52);
      }
      doc.setFont("helvetica", "bold");
      doc.setFontSize(20);
      doc.setTextColor(255, 255, 255);
      doc.text(data.orgName || "VANNY", margin + (invoice.logoDataUrl ? 88 : 22), 67, { maxWidth: 265 });
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(207, 216, 230);
      doc.text(data.branchName ? `BOUTIQUE · ${data.branchName}` : "FACTURE CLIENT", margin + (invoice.logoDataUrl ? 88 : 22), 86, { maxWidth: 270 });
      doc.text(`Tél. boutique · ${data.branchPhone || "à renseigner"}`, margin + (invoice.logoDataUrl ? 88 : 22), 102, { maxWidth: 270 });
      doc.setFont("helvetica", "bold");
      doc.setFontSize(11);
      doc.setTextColor(255, 255, 255);
      doc.text("FACTURE", right - 18, 62, { align: "right" });
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(207, 216, 230);
      doc.text(data.saleId ? `Réf. ${data.saleId.slice(0, 12).toUpperCase()}` : "Reçu de vente", right - 18, 81, { align: "right" });
      doc.text(data.dateLabel, right - 18, 98, { align: "right" });
      cursor = 174;
    } else {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(11);
      doc.setTextColor(255, 255, 255);
      doc.text(`${data.orgName || "VANNY"} · FACTURE (suite)`, margin + 20, 74);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(207, 216, 230);
      doc.text(data.saleId ? `Réf. ${data.saleId.slice(0, 12).toUpperCase()}` : data.dateLabel, right - 18, 74, { align: "right" });
      cursor = 124;
    }
  };

  const drawFooter = () => {
    const pageCount = doc.getNumberOfPages();
    for (let page = 1; page <= pageCount; page++) {
      doc.setPage(page);
      doc.setDrawColor(225, 230, 238);
      doc.line(margin, pageH - 38, right, pageH - 38);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8);
      doc.setTextColor(...muted);
      doc.text("Merci de votre confiance · Facture générée par VANNY MANAGER PRO", margin, pageH - 23);
      doc.text(`${page} / ${pageCount}`, right, pageH - 23, { align: "right" });
    }
  };

  drawHeader();
  // Informations de facturation
  const infoY = cursor;
  doc.setFillColor(...pale);
  doc.roundedRect(margin, infoY, pageW - margin * 2, 76, 8, 8, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(...muted);
  doc.text("FACTURÉ À", margin + 14, infoY + 18);
  doc.text("DÉTAILS DE LA VENTE", 330, infoY + 18);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(...ink);
  doc.text(data.customerName || "Client", margin + 14, infoY + 37, { maxWidth: 230 });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(...muted);
  if (data.customerPhone) doc.text(data.customerPhone, margin + 14, infoY + 55, { maxWidth: 230 });
  doc.setTextColor(...ink);
  doc.text(`Vendeur · ${data.sellerName || "Équipe boutique"}`, 330, infoY + 38, { maxWidth: right - 340 });
  doc.text(PAYMENT_LABELS[data.paymentMethod] ?? data.paymentMethod, 330, infoY + 55, { maxWidth: right - 340 });

  cursor = infoY + 105;
  drawTableHead(cursor);
  cursor += 25;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  data.lines.forEach((line) => {
    const nameLines = doc.splitTextToSize(line.name || "Article", 248) as string[];
    const rowHeight = Math.max(25, nameLines.length * 12 + 12);
    if (cursor + rowHeight > pageH - 100) {
      doc.addPage();
      drawHeader(true);
      drawTableHead(cursor);
      cursor += 25;
    }
    doc.setTextColor(...ink);
    doc.setFont("helvetica", "bold");
    doc.text(nameLines, margin + 12, cursor, { lineHeightFactor: 1.2 });
    doc.setFont("helvetica", "normal");
    doc.setTextColor(...muted);
    doc.text(String(line.qty), 341, cursor, { align: "right" });
    doc.setTextColor(...ink);
    doc.text(formatMoney(line.unitPriceMinor, data.currency), 435, cursor, { align: "right" });
    doc.setFont("helvetica", "bold");
    doc.text(formatMoney(line.qty * line.unitPriceMinor, data.currency), right - 10, cursor, { align: "right" });
    cursor += rowHeight;
    doc.setDrawColor(233, 237, 243);
    doc.line(margin + 10, cursor - 5, right - 10, cursor - 5);
  });

  const discount = Math.max(0, data.discountMinor ?? 0);
  const totalDue = Math.max(0, data.totalMinor - discount);
  if (cursor + 125 > pageH - 60) {
    doc.addPage();
    drawHeader(true);
  }
  cursor += 14;
  const totalBoxY = cursor;
  doc.setFillColor(...pale);
  doc.roundedRect(330, totalBoxY, right - 330, discount > 0 ? 91 : 66, 8, 8, "F");
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(...muted);
  doc.text("Sous-total", 344, totalBoxY + 21);
  doc.text(formatMoney(data.totalMinor, data.currency), right - 12, totalBoxY + 21, { align: "right" });
  if (discount > 0) {
    doc.text("Remise", 344, totalBoxY + 42);
    doc.setTextColor(...accent);
    doc.text(`− ${formatMoney(discount, data.currency)}`, right - 12, totalBoxY + 42, { align: "right" });
  }
  doc.setTextColor(...ink);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text(data.paymentMethod === "credit" ? "RESTE À RÉGLER" : "TOTAL À PAYER", 344, totalBoxY + (discount > 0 ? 70 : 47));
  doc.setTextColor(...accent);
  doc.setFontSize(12);
  doc.text(formatMoney(totalDue, data.currency), right - 12, totalBoxY + (discount > 0 ? 70 : 47), { align: "right" });

  // Signature facultative configurée par le propriétaire.
  const signatureY = totalBoxY + (discount > 0 ? 106 : 82);
  const needsSignaturePage = signatureY + 66 > pageH - 55;
  if (needsSignaturePage) {
    doc.addPage();
    drawHeader(true);
  }
  const finalSignatureY = needsSignaturePage ? 150 : signatureY;
  doc.setDrawColor(210, 218, 230);
  doc.roundedRect(margin, finalSignatureY, 180, 66, 6, 6, "S");
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(...muted);
  doc.text("SIGNATURE / CACHET", margin + 10, finalSignatureY + 13);
  if (invoice.signatureDataUrl) {
    addImageIfSupported(doc, invoice.signatureDataUrl, margin + 10, finalSignatureY + 17, 155, 40);
  } else {
    doc.setDrawColor(185, 195, 210);
    doc.line(margin + 12, finalSignatureY + 51, margin + 166, finalSignatureY + 51);
  }
  drawFooter();
  return doc.output("blob");
}

export function downloadInvoicePdf(pdf: Blob, fileName = "facture-vanny.pdf") {
  const url = URL.createObjectURL(pdf);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/** Partage natif du PDF, sinon téléchargement + ouverture du chat WhatsApp. */
export async function shareInvoicePdf(
  pdf: Blob,
  phone: string | null | undefined,
  message: string,
  fileName = "facture-vanny.pdf",
): Promise<"shared" | "downloaded"> {
  if (typeof File !== "undefined") {
    const file = new File([pdf], fileName, { type: "application/pdf" });
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function" &&
      navigator.canShare &&
      navigator.canShare({ files: [file] })
    ) {
      try {
        await navigator.share({ files: [file], title: "Facture boutique", text: message });
        return "shared";
      } catch {
        // Annulation ou partage non disponible : on passe au téléchargement.
      }
    }
  }

  downloadInvoicePdf(pdf, fileName);
  if (phone) {
    const digits = phone.replace(/[^\d]/g, "");
    if (digits) {
      window.open(`https://wa.me/${digits}?text=${encodeURIComponent(message)}`, "_blank", "noopener,noreferrer");
    }
  }
  return "downloaded";
}
