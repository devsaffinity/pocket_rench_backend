import { Schema, Types, model } from 'mongoose';

/** Master data the admin panel manages. Mechanic profiles and requests store slugs. */
export const CATALOG_TYPES = ['city', 'trade', 'specialty', 'brand', 'certification', 'skill'] as const;
export type CatalogType = (typeof CATALOG_TYPES)[number];

export interface ICatalogItem {
  _id: Types.ObjectId;
  type: CatalogType;
  name: string;
  slug: string;
  isActive: boolean;
  sortOrder: number;
  meta?: {
    state?: string;
    country?: string;
    icon?: string;
    /** Certifications. */
    issuingBody?: string;
    hasExpiry?: boolean;
    requiresDocument?: boolean;
    /** Skills: parent specialty slug. */
    specialty?: string;
  };
  /** Cities only: used for "near me" distance search. */
  location?: { type: 'Point'; coordinates: [number, number] };
}

const catalogSchema = new Schema<ICatalogItem>(
  {
    type: { type: String, enum: CATALOG_TYPES, required: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    meta: {
      state: String,
      country: String,
      icon: String,
      issuingBody: String,
      hasExpiry: Boolean,
      requiresDocument: Boolean,
      specialty: String,
    },
    location: {
      type: { type: String, enum: ['Point'] },
      coordinates: { type: [Number], default: undefined },
    },
  },
  { timestamps: true },
);

catalogSchema.index({ type: 1, slug: 1 }, { unique: true });
catalogSchema.index({ type: 1, isActive: 1, sortOrder: 1, name: 1 });

export const CatalogItem = model<ICatalogItem>('CatalogItem', catalogSchema);
