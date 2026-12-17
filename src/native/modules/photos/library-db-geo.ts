// Geometry helpers (bounding box + great-circle distance) and the decoder for the reverse-geocoding archive Photos stores
// per asset (ZADDITIONALASSETATTRIBUTES.ZREVERSELOCATIONDATA, a bplist wrapping an NSKeyedArchiver archive).
import { parseBplist, PlistUid, unarchiveKeyed, type PlistValue } from "../notes/bplist.js";

const EARTH_RADIUS_KM = 6371.0088;
const KM_PER_DEGREE = 111.195;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface BoundingBox {
  latMin: number;
  latMax: number;
  /** One or two longitude intervals (two when the box crosses the antimeridian; one full interval near the poles). */
  lonRanges: [number, number][];
}

/** Conservative box around a circle: every point within `radiusKm` is inside it (the exact distance is checked afterwards). */
export function boundingBox(latitude: number, longitude: number, radiusKm: number): BoundingBox {
  const dLat = radiusKm / KM_PER_DEGREE;
  const latMin = Math.max(-90, latitude - dLat);
  const latMax = Math.min(90, latitude + dLat);
  const cosMax = Math.cos((Math.max(Math.abs(latMin), Math.abs(latMax)) * Math.PI) / 180);
  // A circle that reaches a pole covers every longitude.
  if (latMin <= -90 || latMax >= 90 || cosMax < 1e-6) return { latMin, latMax, lonRanges: [[-180, 180]] };
  const dLon = Math.min(180, radiusKm / (KM_PER_DEGREE * cosMax));
  if (dLon >= 180) return { latMin, latMax, lonRanges: [[-180, 180]] };
  const lo = longitude - dLon;
  const hi = longitude + dLon;
  if (lo < -180) return { latMin, latMax, lonRanges: [[-180, hi], [lo + 360, 180]] };
  if (hi > 180) return { latMin, latMax, lonRanges: [[lo, 180], [-180, hi - 360]] };
  return { latMin, latMax, lonRanges: [[lo, hi]] };
}

type Dict = { [k: string]: PlistValue };
const isDict = (v: PlistValue | undefined): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array) && !(v instanceof PlistUid);
const str = (v: PlistValue | undefined): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/**
 * Names Photos resolved for an asset's GPS position, most specific first: sub-locality, city, county, state, country, then the
 * points of interest / areas of interest it attached. The archive is private and versioned (`PLRevGeoLocationInfo.version`);
 * anything that does not look like it returns [] instead of guessing.
 */
export function decodeReverseLocation(blob: Uint8Array | null | undefined, maxNames = 30): string[] {
  if (!blob || blob.length < 40) return [];
  let root: PlistValue;
  try {
    root = unarchiveKeyed(parseBplist(blob));
  } catch {
    return [];
  }
  if (!isDict(root) || root.$class !== "PLRevGeoLocationInfo") return [];
  const names: string[] = [];
  const add = (v: PlistValue | undefined): void => {
    const s = str(v);
    if (s && !names.includes(s)) names.push(s);
  };
  const postal = root.postalAddress;
  if (isDict(postal)) for (const k of ["_subLocality", "_city", "_subAdministrativeArea", "_state", "_country"]) add(postal[k]);
  const mapItem = root.mapItem;
  if (isDict(mapItem)) {
    for (const list of [mapItem.sortedPlaceInfos, mapItem.finalPlaceInfos]) {
      if (!Array.isArray(list)) continue;
      for (const info of list) if (isDict(info)) add(info.name);
    }
  }
  return names.slice(0, maxNames);
}
