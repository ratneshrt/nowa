import { nanoid } from "nanoid";
import { deleteMoment, insertMoment } from "../db/db-ops";
import { moments } from "../db/schema";
import { readImageInfo } from "./image";

type MomentRecord = typeof moments.$inferSelect;

// Structural subset of the Workers R2Bucket binding — keeps us off
// @cloudflare/workers-types for the few calls we make.
export type MomentBucket = {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
};

export type MomentDeps = {
  bucket: MomentBucket;
  // Tells ratne.sh to refresh its cached moments. Must never throw.
  notifySite: () => Promise<void>;
};

// How many moments the home desk shows. These stay public whatever their age.
export const MOMENTS_ON_HOME = 4;
// Default for MOMENTS_PUBLIC_DAYS: how long a moment stays on the site.
export const DEFAULT_PUBLIC_DAYS = 30;

export function publicCutoff(days: number, now = Date.now()): Date {
  return new Date(now - days * 24 * 60 * 60 * 1000);
}
export const CAPTION_MAX = 140;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_LQIP_CHARS = 6000;

export class MomentError extends Error {}

export function normaliseCaption(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const caption = raw.trim().replace(/\s+/g, " ");
  if (!caption) return null;
  if (caption.length > CAPTION_MAX) {
    throw new MomentError(`caption must be ${CAPTION_MAX} characters or fewer`);
  }
  return caption;
}

function normaliseLqip(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (!raw.startsWith("data:image/") || raw.length > MAX_LQIP_CHARS) return null;
  return raw;
}

type CreateMomentParams = {
  bytes: Uint8Array;
  caption: string | null;
  lqip?: unknown;
  origin: "tg" | "cli" | "web";
  telegramMessageId?: number;
  timestamp?: Date;
};

export async function createMoment(
  deps: MomentDeps,
  params: CreateMomentParams
): Promise<MomentRecord | null> {
  if (params.bytes.length > MAX_BYTES) throw new MomentError("image must be 10MB or smaller");
  const info = readImageInfo(params.bytes);
  if (!info || !info.width || !info.height) {
    throw new MomentError("unsupported image — send a jpeg, png or webp");
  }

  const uid = nanoid(10);
  const r2Key = `moments/${uid}.${info.ext}`;

  // Keys are never reused, so the object can be cached forever.
  await deps.bucket.put(r2Key, params.bytes, {
    httpMetadata: {
      contentType: info.mime,
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  const row = await insertMoment({
    uid,
    r2Key,
    width: info.width,
    height: info.height,
    caption: params.caption,
    lqip: normaliseLqip(params.lqip),
    telegramMessageId: params.telegramMessageId,
    origin: params.origin,
    timestamp: params.timestamp ?? new Date(),
  });

  if (!row) {
    // Duplicate Telegram delivery — drop the object we just wrote.
    await deps.bucket.delete(r2Key);
    return null;
  }

  await deps.notifySite();
  return row;
}

export async function removeMoment(
  deps: MomentDeps,
  uid: string
): Promise<MomentRecord | null> {
  const row = await deleteMoment(uid);
  if (!row) return null;
  await deps.bucket.delete(row.r2Key);
  await deps.notifySite();
  return row;
}

export function toPublicMoment(row: MomentRecord) {
  return {
    uid: row.uid,
    key: row.r2Key,
    width: row.width,
    height: row.height,
    caption: row.caption,
    lqip: row.lqip,
    origin: row.origin ?? "cli",
    pinned: row.pinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Studio view: also says whether the site shows it and whether the image is gone.
export function toArchiveMoment(row: MomentRecord, cutoff: Date, newestIds: Set<number>) {
  const purged = row.purgedAt !== null;
  return {
    ...toPublicMoment(row),
    featured: row.featured,
    purged,
    public:
      !purged &&
      (row.featured || row.pinned || row.createdAt >= cutoff || newestIds.has(row.id)),
  };
}
