import type firebase from "firebase-admin";
import { getFirestoreDb } from "./firebase";

export interface SafeSpot {
  spot_id: string;
  name: string;
  latitude: number;
  longitude: number;
  directions_note: string;
}

export interface NearestSafeSpot extends SafeSpot {
  distance_meters: number;
  walking_minutes: number;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
let cachedSpots: { expiresAt: number; spots: SafeSpot[] } | null = null;

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export async function loadSafeSpots(
  db?: firebase.firestore.Firestore,
  opts?: { bypassCache?: boolean },
): Promise<SafeSpot[]> {
  const now = Date.now();
  if (!db && !opts?.bypassCache && cachedSpots && cachedSpots.expiresAt > now) {
    return cachedSpots.spots;
  }

  const firestore = db ?? getFirestoreDb();
  const snap = await firestore.collection("safe_spots").limit(100).get();
  const docs: SafeSpot[] = [];

  for (const doc of snap.docs) {
    const data = doc.data() as Partial<SafeSpot> & { active?: boolean };
    if (data.active === false) {
      continue;
    }
    if (
      typeof data.name === "string" &&
      typeof data.latitude === "number" &&
      Number.isFinite(data.latitude) &&
      typeof data.longitude === "number" &&
      Number.isFinite(data.longitude)
    ) {
      docs.push({
        spot_id: typeof data.spot_id === "string" ? data.spot_id : doc.id,
        name: data.name,
        latitude: data.latitude,
        longitude: data.longitude,
        directions_note:
          typeof data.directions_note === "string" ? data.directions_note : "",
      });
    }
  }

  if (docs.length === 0) {
    throw new Error(
      'No active safe spots found in Firestore collection "safe_spots" :c',
    );
  }

  if (!db) {
    cachedSpots = { expiresAt: now + CACHE_TTL_MS, spots: docs };
  }
  return docs;
}

export function clearSafeSpotsCache(): void {
  cachedSpots = null;
}

export async function findNearestSafeSpot(
  latitude: number,
  longitude: number,
  db?: firebase.firestore.Firestore,
): Promise<NearestSafeSpot> {
  const spots = await loadSafeSpots(db);
  let best: SafeSpot = spots[0];
  let bestDist = haversineMeters(
    latitude,
    longitude,
    best.latitude,
    best.longitude,
  );

  for (let i = 1; i < spots.length; i++) {
    const candidate = spots[i];
    const dist = haversineMeters(
      latitude,
      longitude,
      candidate.latitude,
      candidate.longitude,
    );
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }

  const distanceMeters = Math.round(bestDist);
  const walkingMinutes = Math.max(1, Math.ceil(distanceMeters / 80));

  return {
    ...best,
    distance_meters: distanceMeters,
    walking_minutes: walkingMinutes,
  };
}
