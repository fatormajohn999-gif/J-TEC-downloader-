const DATA_IMAGE_URI_REGEX =
  /^data:image\/(jpeg|jpg|png|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;

export function isValidImageDataUri(raw?: string | null): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const match = trimmed.match(DATA_IMAGE_URI_REGEX);
  if (!match) return false;
  const b64 = match[2].replace(/\s+/g, '');
  if (b64.length < 16 || b64.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(b64);
}

export function sanitizeMediaThumbnailSrc(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (
    lower === 'null' ||
    lower === 'undefined' ||
    lower === 'none' ||
    lower === '[object object]'
  ) {
    return null;
  }

  if (lower.startsWith('data:')) {
    const match = trimmed.match(DATA_IMAGE_URI_REGEX);
    if (!match) return null;
    const subtype = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
    const b64 = match[2].replace(/\s+/g, '');
    if (b64.length < 16 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return null;
    }
    return `data:image/${subtype};base64,${b64}`;
  }

  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('blob:') ||
    lower.startsWith('file://') ||
    lower.startsWith('capacitor://')
  ) {
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.hostname
      ) {
        return null;
      }
      return trimmed;
    } catch {
      return null;
    }
  }

  return null;
}
