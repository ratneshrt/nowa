// Set, rename and delete my location. Telegram, the CLI (via the API) and the
// studio (via the API) all come through here, so they behave the same.
import {
  type LocationRecord,
  type Origin,
  deleteLocations,
  getCurrentLocation,
  insertLocation,
  renameLocation,
} from "../db/db-ops";
import { type Place, placeFromCoords, searchPlace, shortName } from "./geocode";

export type PublicLocation = {
  label: string;
  place: string;
  lat: number;
  lon: number;
  timezone: string;
  origin: Origin | null;
  updatedAt: Date;
};

export class LocationError extends Error {}

const LABEL_MAX = 40;

export function cleanLabel(raw: string): string {
  const label = raw.trim().replace(/\s+/g, " ").toLowerCase();
  if (!label) throw new LocationError("name can't be empty");
  if (label.length > LABEL_MAX) throw new LocationError(`name is too long (max ${LABEL_MAX})`);
  return label;
}

export function toPublic(row: LocationRecord): PublicLocation {
  return {
    label: row.label,
    place: row.place,
    lat: row.lat,
    lon: row.lon,
    timezone: row.timezone,
    origin: row.origin,
    updatedAt: row.createdAt,
  };
}

const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

// Set from what I typed: the best match, labelled with my own word for it
// ("banaras" stays "banaras" even though the place is Varanasi).
export async function setFromQuery(query: string, origin: Origin, label?: string) {
  const q = query.trim();
  if (!q) throw new LocationError("say where: a city, or \"city, country\"");
  const [best, ...others] = await searchPlace(q);
  if (!best) throw new LocationError(`couldn't find "${q}". try "city, country"`);
  const row = await insertLocation({ ...best, label: cleanLabel(label ?? q.split(",")[0]), origin });
  return { location: toPublic(row), others };
}

// Set from a pin (Telegram share, or the studio's "use my location").
export async function setFromCoords(lat: number, lon: number, origin: Origin, label?: string) {
  if (!isNum(lat) || !isNum(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new LocationError("bad coordinates");
  const found = await placeFromCoords(lat, lon);
  const row = await insertLocation({ ...found, label: cleanLabel(label ?? shortName(found.place)), origin });
  return toPublic(row);
}

// Set from a result I already picked from search, without looking it up again.
export async function setFromPlace(p: Partial<Place>, origin: Origin, label?: string) {
  if (!p.place || !p.timezone || !isNum(p.lat) || !isNum(p.lon)) throw new LocationError("incomplete place");
  const row = await insertLocation({
    place: p.place, timezone: p.timezone, lat: Math.round(p.lat * 100) / 100, lon: Math.round(p.lon * 100) / 100,
    label: cleanLabel(label ?? shortName(p.place)), origin,
  });
  return toPublic(row);
}

export async function rename(label: string) {
  const row = await renameLocation(cleanLabel(label));
  if (!row) throw new LocationError("no location set yet");
  return toPublic(row);
}

export async function current() {
  const row = await getCurrentLocation();
  return row ? toPublic(row) : null;
}

export { deleteLocations as forget, searchPlace as search };
