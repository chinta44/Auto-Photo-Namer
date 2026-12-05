import { LocationData } from '../types';

/** Reverse-geocodes coordinates into a human-readable address / nearby place name (best effort). */
async function lookupAddress(lat: number, lon: number): Promise<{ address?: string; placeName?: string }> {
  try {
    // OpenStreetMap Nominatim reverse geocoding
    const response = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1`,
      {
        headers: {
          'Accept-Language': 'ja,en',
        },
      }
    );
    if (response.ok) {
      const data = await response.json();
      if (data && data.address) {
        const addr = data.address;
        // Extract restaurant, amenity, shop, or building name if available
        const placeName =
          addr.restaurant ||
          addr.cafe ||
          addr.fast_food ||
          addr.pub ||
          addr.bar ||
          addr.amenity ||
          addr.shop ||
          addr.building ||
          data.name ||
          '';

        const city = addr.city || addr.town || addr.ward || addr.suburb || '';
        const road = addr.road || '';
        const address = [city, road].filter(Boolean).join(' ');
        return { address: address || undefined, placeName: placeName || undefined };
      }
    }
  } catch (err) {
    console.warn('Reverse geocoding fetch failed:', err);
  }
  return {};
}

/**
 * Builds LocationData for known coordinates (e.g. read from a photo's EXIF GPS),
 * enriched with a reverse-geocoded address / place name when available.
 */
export async function locationFromCoordinates(latitude: number, longitude: number): Promise<LocationData> {
  const { address, placeName } = await lookupAddress(latitude, longitude);
  return { latitude, longitude, address, placeName };
}

export async function getCurrentLocationData(): Promise<LocationData | null> {
  if (!('geolocation' in navigator)) {
    console.warn('Geolocation is not supported by this browser.');
    return null;
  }

  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        const { address, placeName } = await lookupAddress(lat, lon);
        resolve({
          latitude: lat,
          longitude: lon,
          address,
          placeName,
        });
      },
      (error) => {
        console.warn('Geolocation permission error or timeout:', error.message);
        resolve(null);
      },
      {
        enableHighAccuracy: true,
        timeout: 8000,
        maximumAge: 60000,
      }
    );
  });
}
