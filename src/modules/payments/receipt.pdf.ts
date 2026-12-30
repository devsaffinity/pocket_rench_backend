import PDFDocument from 'pdfkit';
import { formatUsd } from '../../utils/money';
import type { getReceipt } from './payments.service';

type Receipt = Awaited<ReturnType<typeof getReceipt>>;

export function renderReceiptPdf(receipt: Receipt): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', margin: 36 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const row = (label: string, value: string, bold = false) => {
      const y = doc.y;
      doc.font('Helvetica').fillColor('#555').text(label, 36, y);
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#000').text(value, 36, y, { align: 'right' });
      doc.moveDown(0.4);
    };

    doc.font('Helvetica-Bold').fontSize(18).text('Pocket Wrench');
    doc.font('Helvetica').fontSize(10).fillColor('#555').text('Receipt');
    doc.moveDown();
    doc.fillColor('#000').fontSize(10);
    row('Receipt', receipt.receiptNo ?? '-');
    row('Status', receipt.status.replace('_', ' '));
    row('Paid', receipt.paidAt ? new Date(receipt.paidAt).toUTCString() : '-');
    row('Payment method', receipt.method ?? '-');
    doc.moveDown(0.5);
    row('Expert', receipt.expert?.fullName ?? '-');
    row('Service', receipt.service ?? '-');
    row('Request', receipt.request?.title ?? '-');
    doc.moveDown(0.5);
    if (receipt.breakdown) {
      row('Service price', formatUsd(receipt.breakdown.servicePriceCents));
      if (receipt.breakdown.offer) row(`Offer · ${receipt.breakdown.offer.title}`, formatUsd(-receipt.breakdown.offer.discountCents));
      row(`Service fee (${receipt.breakdown.serviceFeePercent}%)`, formatUsd(receipt.breakdown.serviceFeeCents));
    }
    row('Total paid', formatUsd(receipt.amountCents), true);
    for (const r of receipt.refunds) row(`Refunded · ${new Date(r.createdAt).toDateString()}`, formatUsd(-r.amountCents));
    if (receipt.refundedCents) row('Net charged', formatUsd(receipt.netChargedCents), true);
    doc.end();
  });
}
