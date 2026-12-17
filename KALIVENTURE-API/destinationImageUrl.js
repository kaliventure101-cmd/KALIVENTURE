function encodeObjectPath(path) {
  return path.split('/').filter(Boolean).map((segment) => {
    try {
      return encodeURIComponent(decodeURIComponent(segment));
    } catch (_error) {
      return encodeURIComponent(segment);
    }
  }).join('/');
}

function publicDestinationImageUrl(value, supabaseUrl) {
  if (typeof value !== 'string' || !value.trim() || !supabaseUrl) return null;

  const raw = value.trim();
  let url;
  try {
    url = new URL(raw, `${supabaseUrl.replace(/\/+$/, '')}/`);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
  } catch (_error) {
    return null;
  }

  if (!/^https?:\/\//i.test(raw)) {
    const relativePath = url.pathname.replace(/^\/+/, '');
    if (/^storage\/v1\/object\//i.test(relativePath)) {
      url.pathname = `/${relativePath}`;
    } else {
      const objectPath = relativePath.replace(/^place-images\/+/i, '');
      url.pathname = `/storage/v1/object/public/place-images/${encodeObjectPath(objectPath)}`;
    }
  }

  const storagePath = url.pathname.match(/^(.*\/storage\/v1\/object\/)(?:sign|authenticated|public)\/place-images\/(.+)$/i);
  if (storagePath) {
    url.pathname = `${storagePath[1]}public/place-images/${storagePath[2]}`;
    url.search = '';
  }

  return url.toString();
}

module.exports = { publicDestinationImageUrl };
