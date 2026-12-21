export interface BoundingBox {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLng: number;
  readonly maxLng: number;
}

export interface ZoneCheckResult {
  inUniversitiMalaya: boolean;
  latitude: number;
  longitude: number;
  bounds: BoundingBox;
  reason: string;
}

// um bounding box (sc: osm~!)
export const UNIVERSITI_MALAYA_BOUNDS: BoundingBox = Object.freeze({
  minLat: 3.1100,
  maxLat: 3.1350,
  minLng: 101.6450,
  maxLng: 101.6650,
});

export function validateCoordinates(latitude: number, longitude: number): void {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error("Latitude and longitude must be finite numbers.");
  }
  if (latitude < -90 || latitude > 90) {
    throw new Error(`Latitude out of range (-90 to 90): ${latitude}`);
  }
  if (longitude < -180 || longitude > 180) {
    throw new Error(`Longitude out of range (-180 to 180): ${longitude}`);
  }
}

export function isInsideUniversitiMalaya(
  latitude: number,
  longitude: number,
  bounds: BoundingBox = UNIVERSITI_MALAYA_BOUNDS
): boolean {
  validateCoordinates(latitude, longitude);
  return (
    latitude >= bounds.minLat &&
    latitude <= bounds.maxLat &&
    longitude >= bounds.minLng &&
    longitude <= bounds.maxLng
  );
}

export function checkUniversitiMalayaZone(
  latitude: number,
  longitude: number,
  bounds: BoundingBox = UNIVERSITI_MALAYA_BOUNDS
): ZoneCheckResult {
  const inside = isInsideUniversitiMalaya(latitude, longitude, bounds);
  return {
    inUniversitiMalaya: inside,
    latitude,
    longitude,
    bounds,
    reason: inside
      ? "Coordinates are within the Universiti Malaya campus bounding box."
      : "Coordinates are outside the Universiti Malaya campus bounding box.",
  };
}
