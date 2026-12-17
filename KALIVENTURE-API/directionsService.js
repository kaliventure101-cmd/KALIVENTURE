const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const KALIBO_BOUNDS = { south: 11.6568013, west: 122.3377382, north: 11.8739475, east: 122.5304874 };
const OPENROUTESERVICE_BASE_URL = 'https://api.heigit.org/openrouteservice';
const routeCache = new Map();
const profileByMode = {
  drive: 'driving-car',
  walk: 'foot-walking',
};

function routeCacheKey(waypoints, mode) {
  return JSON.stringify([
    profileByMode[mode],
    waypoints.map(({ latitude, longitude }) => [Number(longitude), Number(latitude)]),
  ]);
}

function validRouteCoordinates(coordinates) {
  return Array.isArray(coordinates) && coordinates.length >= 2
    && coordinates.every((point) => Array.isArray(point) && point.length >= 2
      && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1]))
      && Number(point[0]) >= KALIBO_BOUNDS.west && Number(point[0]) <= KALIBO_BOUNDS.east
      && Number(point[1]) >= KALIBO_BOUNDS.south && Number(point[1]) <= KALIBO_BOUNDS.north);
}

function normalizeRoute(payload) {
  const feature = payload?.features?.[0];
  const geometry = feature?.geometry?.coordinates;
  const summary = feature?.properties?.summary;
  if (!validRouteCoordinates(geometry) || !summary) {
    throw new Error('The routing service returned an invalid route.');
  }

  const steps = (feature.properties.segments || []).flatMap((segment) => segment.steps || [])
    .map((step) => ({
      instruction: String(step.instruction || 'Continue'),
      distance: Number(step.distance) || 0,
      name: String(step.name || '').trim(),
    }));

  return {
    distanceMeters: Number(summary.distance),
    durationSeconds: Number(summary.duration),
    geometry,
    steps,
  };
}

function isJsonContentType(contentType) {
  return /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(String(contentType || '').trim());
}

function providerError(message, diagnostics = {}) {
  const error = new Error(message);
  Object.assign(error, diagnostics);
  return error;
}

async function requestPayload(url, options, fetchImpl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  let responseText;
  try {
    response = await fetchImpl(url, { ...options, signal: controller.signal });
    responseText = await response.text();
  } catch (requestError) {
    const diagnostics = {
      url,
      status: null,
      contentType: null,
      body: String(requestError?.message || 'Network request failed.').slice(0, 200),
    };
    if (process.env.NODE_ENV !== 'production') {
      console.warn('OpenRouteService request failed.', diagnostics);
    }
    const error = providerError(requestError?.name === 'AbortError'
      ? 'The road routing service request timed out.'
      : 'The road routing service request failed.', {
      ...diagnostics,
      status: requestError?.name === 'AbortError' ? 504 : null,
    });
    error.cause = requestError;
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const contentType = response.headers?.get?.('content-type') || '';
  const diagnostics = {
    url,
    status: response.status,
    contentType: contentType || null,
    body: responseText.slice(0, 200),
  };
  if (process.env.NODE_ENV !== 'production') {
    console.info('OpenRouteService response.', diagnostics);
  }
  if (!isJsonContentType(contentType)) {
    throw providerError('The routing service returned a non-JSON response.', diagnostics);
  }
  if (!response.ok) {
    throw providerError('The road routing service request failed.', diagnostics);
  }
  try {
    return JSON.parse(responseText);
  } catch (_parseError) {
    throw providerError('The routing service returned invalid JSON.', diagnostics);
  }
}

async function getOpenRouteServiceDirections(waypoints, mode, apiKey, fetchImpl) {
  const profile = profileByMode[mode];
  const url = `${OPENROUTESERVICE_BASE_URL}/v2/directions/${profile}/geojson`;
  const payload = await requestPayload(url, {
    method: 'POST',
    headers: {
      Authorization: apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      coordinates: waypoints.map(({ latitude, longitude }) => [Number(longitude), Number(latitude)]),
      instructions: true,
      language: 'en',
    }),
  }, fetchImpl);
  try {
    const route = normalizeRoute(payload);
    if (!Number.isFinite(route.distanceMeters) || !Number.isFinite(route.durationSeconds)) {
      throw new Error('The routing service returned invalid route measurements.');
    }
    return route;
  } catch (routeError) {
    routeError.url = url;
    throw routeError;
  }
}

async function getDirections(waypoints, mode, apiKey, fetchImpl = global.fetch) {
  if (!profileByMode[mode]) throw new Error('Choose drive or walk routing.');
  if (!apiKey) {
    throw providerError('OpenRouteService is not configured.', { status: 503 });
  }
  const cacheKey = routeCacheKey(waypoints, mode);
  const cached = routeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    routeCache.delete(cacheKey);
    routeCache.set(cacheKey, cached);
    return cached.route;
  }
  if (cached) routeCache.delete(cacheKey);

  const route = await getOpenRouteServiceDirections(waypoints, mode, apiKey, fetchImpl);
  routeCache.set(cacheKey, { route, expiresAt: Date.now() + CACHE_TTL_MS });
  while (routeCache.size > MAX_CACHE_ENTRIES) routeCache.delete(routeCache.keys().next().value);
  return route;
}

function clearDirectionsCache() {
  routeCache.clear();
}

module.exports = {
  clearDirectionsCache,
  getDirections,
  routeCacheKey,
};
