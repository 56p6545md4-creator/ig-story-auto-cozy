// Shared pure selection logic. The caller supplies the actual regular files in backgrounds/.
export const IMAGE_EXTENSIONS = Object.freeze(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);

function isFileName(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('.')
    && !/[\/\\\u0000-\u001f\u007f]/u.test(value);
}

function extensionOf(file) {
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(dot).toLowerCase() : '';
}

export function chooseBackground(files, date, requested, {
  imageExtensions = IMAGE_EXTENSIONS, rotationExtensions = imageExtensions,
} = {}) {
  const available = files.filter((file) => isFileName(file) && rotationExtensions.includes(extensionOf(file))).sort();
  if (isFileName(requested) && imageExtensions.includes(extensionOf(requested)) && available.includes(requested)) {
    return { file: requested, source: 'override' };
  }
  if (!available.length) return { file: null, source: 'none' };

  // The override never advances or resets the existing date-based cycle.
  const dayIndex = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
  if (!Number.isFinite(dayIndex)) return { file: null, source: 'none' };
  return { file: available[((dayIndex % available.length) + available.length) % available.length], source: 'rotation' };
}
