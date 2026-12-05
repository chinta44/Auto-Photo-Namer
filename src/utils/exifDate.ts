// Reads the date a photo was taken, so imported photos are named with their own date
// instead of "today". No dependencies: a small EXIF (JPEG APP1) reader.

const TAG_EXIF_IFD_POINTER = 0x8769;
const TAG_GPS_IFD_POINTER = 0x8825;
const TAG_DATE_TIME_ORIGINAL = 0x9003;
const TAG_DATE_TIME_DIGITIZED = 0x9004;
const TAG_DATE_TIME = 0x0132;
const TAG_GPS_LAT_REF = 0x0001;
const TAG_GPS_LATITUDE = 0x0002;
const TAG_GPS_LON_REF = 0x0003;
const TAG_GPS_LONGITUDE = 0x0004;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Formats a timestamp as a local "YYYY-MM-DD". */
export function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function readAscii(view: DataView, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length && offset + i < view.byteLength; i++) {
    const c = view.getUint8(offset + i);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

function toDateString(exif: string): string | null {
  const m = exif.match(/^(\d{4}):(\d{2}):(\d{2})[ T]/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1990 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const nextYear = new Date().getFullYear() + 1;
  if (y > nextYear) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Extracts "YYYY-MM-DD" from the EXIF block of a JPEG (first bytes of the file are enough). */
export function parseExifDate(buffer: ArrayBuffer): string | null {
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;

    let pos = 2;
    while (pos + 4 < view.byteLength) {
      if (view.getUint8(pos) !== 0xff) return null;
      const marker = view.getUint8(pos + 1);
      if (marker === 0xda || marker === 0xd9) return null; // start of scan / end of image: no EXIF found
      const size = view.getUint16(pos + 2);
      if (marker === 0xe1 && readAscii(view, pos + 4, 4) === 'Exif') {
        return parseTiff(view, pos + 10);
      }
      pos += 2 + size;
    }
  } catch {
    // truncated / malformed - treat as "no date"
  }
  return null;
}

function parseTiff(view: DataView, tiffStart: number): string | null {
  const byteOrder = view.getUint16(tiffStart);
  const little = byteOrder === 0x4949;
  if (!little && byteOrder !== 0x4d4d) return null;
  const u16 = (o: number) => view.getUint16(tiffStart + o, little);
  const u32 = (o: number) => view.getUint32(tiffStart + o, little);
  if (u16(2) !== 0x002a) return null;

  const readIfd = (ifdOffset: number): Map<number, { type: number; count: number; valueOffset: number }> => {
    const map = new Map<number, { type: number; count: number; valueOffset: number }>();
    const count = u16(ifdOffset);
    for (let i = 0; i < count; i++) {
      const entry = ifdOffset + 2 + i * 12;
      map.set(u16(entry), { type: u16(entry + 2), count: u32(entry + 4), valueOffset: entry + 8 });
    }
    return map;
  };
  const readString = (e: { type: number; count: number; valueOffset: number }): string | null => {
    if (e.type !== 2 || e.count < 10) return null;
    const dataOffset = e.count <= 4 ? e.valueOffset : u32(e.valueOffset);
    return readAscii(view, tiffStart + dataOffset, e.count);
  };

  const ifd0 = readIfd(u32(4));
  const exifPtr = ifd0.get(TAG_EXIF_IFD_POINTER);
  if (exifPtr) {
    const exifIfd = readIfd(u32(exifPtr.valueOffset));
    for (const tag of [TAG_DATE_TIME_ORIGINAL, TAG_DATE_TIME_DIGITIZED]) {
      const e = exifIfd.get(tag);
      const s = e ? readString(e) : null;
      const date = s ? toDateString(s) : null;
      if (date) return date;
    }
  }
  const dt = ifd0.get(TAG_DATE_TIME);
  const s = dt ? readString(dt) : null;
  return s ? toDateString(s) : null;
}

/**
 * The date a picked file was taken ("YYYY-MM-DD"): EXIF DateTimeOriginal when the file has it,
 * otherwise the file's last-modified date. Returns null if neither is usable.
 */
export async function readCapturedDate(file: File): Promise<string | null> {
  try {
    if (/jpe?g/i.test(file.type) || /\.jpe?g$/i.test(file.name)) {
      const head = await file.slice(0, 262144).arrayBuffer();
      const exif = parseExifDate(head);
      if (exif) return exif;
    }
  } catch {
    // fall through to lastModified
  }
  if (file.lastModified && file.lastModified > 0) {
    const d = formatLocalDate(file.lastModified);
    const year = Number(d.slice(0, 4));
    if (year >= 1990) return d;
  }
  return null;
}

export interface ExifGps {
  latitude: number;
  longitude: number;
}

/** Extracts GPS coordinates from the EXIF block of a JPEG (same head bytes as the date). */
export function parseExifGps(buffer: ArrayBuffer): ExifGps | null {
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;

    let pos = 2;
    while (pos + 4 < view.byteLength) {
      if (view.getUint8(pos) !== 0xff) return null;
      const marker = view.getUint8(pos + 1);
      if (marker === 0xda || marker === 0xd9) return null; // start of scan / end of image: no EXIF found
      const size = view.getUint16(pos + 2);
      if (marker === 0xe1 && readAscii(view, pos + 4, 4) === 'Exif') {
        return parseTiffGps(view, pos + 10);
      }
      pos += 2 + size;
    }
  } catch {
    // truncated / malformed - treat as "no GPS"
  }
  return null;
}

function parseTiffGps(view: DataView, tiffStart: number): ExifGps | null {
  const byteOrder = view.getUint16(tiffStart);
  const little = byteOrder === 0x4949;
  if (!little && byteOrder !== 0x4d4d) return null;
  const u16 = (o: number) => view.getUint16(tiffStart + o, little);
  const u32 = (o: number) => view.getUint32(tiffStart + o, little);
  if (u16(2) !== 0x002a) return null;

  interface IfdEntry {
    type: number;
    count: number;
    valueOffset: number; // offset (from TIFF start) of the 4-byte value field
  }
  const readIfd = (ifdOffset: number): Map<number, IfdEntry> => {
    const map = new Map<number, IfdEntry>();
    const count = u16(ifdOffset);
    for (let i = 0; i < count; i++) {
      const entry = ifdOffset + 2 + i * 12;
      map.set(u16(entry), { type: u16(entry + 2), count: u32(entry + 4), valueOffset: entry + 8 });
    }
    return map;
  };
  // Byte size of one component of an EXIF field type.
  const typeSize = (type: number): number => {
    switch (type) {
      case 1: case 2: case 7: return 1;
      case 3: return 2;
      case 4: case 9: return 4;
      case 5: case 10: return 8;
      default: return 0;
    }
  };
  const dataOffset = (e: IfdEntry): number =>
    e.count * typeSize(e.type) <= 4 ? e.valueOffset : u32(e.valueOffset);
  const readRef = (e: IfdEntry | undefined): string | null => {
    if (!e || e.type !== 2 || e.count < 1) return null;
    return readAscii(view, tiffStart + dataOffset(e), e.count);
  };
  const readDms = (e: IfdEntry | undefined): number | null => {
    if (!e || e.type !== 5 || e.count !== 3) return null; // 3 unsigned rationals: deg, min, sec
    const base = tiffStart + dataOffset(e);
    const parts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const num = view.getUint32(base + i * 8, little);
      const den = view.getUint32(base + i * 8 + 4, little);
      if (den === 0) return null;
      parts.push(num / den);
    }
    return parts[0] + parts[1] / 60 + parts[2] / 3600;
  };

  const ifd0 = readIfd(u32(4));
  const gpsPtr = ifd0.get(TAG_GPS_IFD_POINTER);
  if (!gpsPtr) return null;
  const gpsIfd = readIfd(u32(gpsPtr.valueOffset));

  const lat = readDms(gpsIfd.get(TAG_GPS_LATITUDE));
  const lon = readDms(gpsIfd.get(TAG_GPS_LONGITUDE));
  if (lat === null || lon === null) return null;

  const latRef = readRef(gpsIfd.get(TAG_GPS_LAT_REF));
  const lonRef = readRef(gpsIfd.get(TAG_GPS_LON_REF));
  const latitude = latRef && latRef.startsWith('S') ? -lat : lat;
  const longitude = lonRef && lonRef.startsWith('W') ? -lon : lon;

  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  if (latitude === 0 && longitude === 0) return null; // "null island" = no real fix
  return { latitude, longitude };
}

/**
 * The location where a picked photo was taken, from its EXIF GPS block.
 * Returns null when the file has no usable GPS data (caller falls back to the current location).
 */
export async function readCapturedLocation(file: File): Promise<ExifGps | null> {
  try {
    if (/jpe?g/i.test(file.type) || /\.jpe?g$/i.test(file.name)) {
      const head = await file.slice(0, 262144).arrayBuffer();
      return parseExifGps(head);
    }
  } catch {
    // treat as "no GPS"
  }
  return null;
}
