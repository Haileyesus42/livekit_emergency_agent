import { logger } from '../config/logger.js';

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/reverse';

// Reverse-geocodes coordinates into a short human-readable string like
// "Bole, Addis Ababa" for the voice agent to speak. Never throws — a slow or
// failed geocode must not block the emergency call chain; callers fall back
// to raw coordinates via formatCoordinatesFallback().
export async function reverseGeocode(latitude, longitude, { timeoutMs = 4000 } = {}) {
  if (latitude == null || longitude == null) return null;

  const url = new URL(NOMINATIM_URL);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('lat', String(latitude));
  url.searchParams.set('lon', String(longitude));
  url.searchParams.set('zoom', '14');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('accept-language', 'en');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Umojee-Emergency-App/1.0 (ops@umojee.app)' },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Geocoding service returned HTTP ${response.status}`);
    }

    const data = await response.json();
    const addr = data.address ?? {};
    const area = addr.suburb || addr.neighbourhood || addr.city_district || addr.town || addr.village;
    const city = addr.city || addr.town || addr.state;
    const parts = [area, city].filter(Boolean);

    return parts.length ? parts.join(', ') : (data.display_name ?? null);
  } catch (err) {
    logger.warn({ err: err.message, latitude, longitude }, 'Reverse geocoding failed, falling back to raw coordinates');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function formatCoordinatesFallback(latitude, longitude) {
  return `latitude ${latitude.toFixed(4)}, longitude ${longitude.toFixed(4)}`;
}
