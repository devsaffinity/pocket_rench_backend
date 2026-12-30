import { Schema, model } from 'mongoose';

interface ICounter {
  _id: string;
  seq: number;
}

const counterSchema = new Schema<ICounter>({ _id: { type: String, required: true }, seq: { type: Number, default: 0 } });

export const Counter = model<ICounter>('Counter', counterSchema);

export async function nextSequence(name: string): Promise<number> {
  const doc = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return doc!.seq;
}

/** PW-2026-001284 */
export async function nextReceiptNo(date = new Date()): Promise<string> {
  const year = date.getUTCFullYear();
  const seq = await nextSequence(`receipt-${year}`);
  return `PW-${year}-${String(seq).padStart(6, '0')}`;
}

/** DSP-0192 */
export async function nextCaseNo(): Promise<string> {
  const seq = await nextSequence('refund-case');
  return `DSP-${String(seq).padStart(4, '0')}`;
}
