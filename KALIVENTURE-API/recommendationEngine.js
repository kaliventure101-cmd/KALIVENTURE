const INTEREST_RULES = {
  nature: { label: 'Nature', terms: ['nature', 'park', 'beach', 'eco', 'garden', 'outdoor', 'wildlife'] },
  culture: { label: 'Culture', terms: ['culture', 'history', 'heritage', 'museum', 'cathedral', 'church', 'festival', 'ati-atihan'] },
  food: { label: 'Food', terms: ['food', 'restaurant', 'drink', 'pastry', 'bakery', 'eat'] },
  cafes: { label: 'Cafes', terms: ['cafe', 'café', 'coffee'] },
  relax: { label: 'Relax', terms: ['relax', 'spa', 'beach', 'garden', 'waterfront'] },
  shopping: { label: 'Shopping', terms: ['shop', 'shopping', 'market', 'store', 'mall'] },
};

const KALIBO_BOUNDS = { south: 11.6568013, west: 122.3377382, north: 11.8739475, east: 122.5304874 };

function normalizedOptions(value) {
  return (Array.isArray(value) ? value : value == null ? [] : [value])
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean);
}

function matchesInterest(place, interestId) {
  const rule = INTEREST_RULES[String(interestId || '').toLowerCase()];
  if (!rule) return false;
  const category = String(place.category || '').toLowerCase();
  return rule.terms.some((term) => category.includes(term));
}

function distanceKm(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(second.latitude - first.latitude);
  const longitudeDifference = radians(second.longitude - first.longitude);
  const value = Math.min(1, Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude))
    * Math.sin(longitudeDifference / 2) ** 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function validKaliboPoint(point) {
  return point
    && Number.isFinite(Number(point.latitude))
    && Number.isFinite(Number(point.longitude))
    && Number(point.latitude) >= KALIBO_BOUNDS.south
    && Number(point.latitude) <= KALIBO_BOUNDS.north
    && Number(point.longitude) >= KALIBO_BOUNDS.west
    && Number(point.longitude) <= KALIBO_BOUNDS.east;
}

function hasUserPreferences(preferences = {}) {
  return normalizedOptions(preferences.interests).length > 0
    || Boolean(String(preferences.budget || '').trim())
    || Boolean(String(preferences.group_size || '').trim())
    || Boolean(String(preferences.time_available || '').trim());
}

function calculateRecommendation(place, preferences = {}, ratingsByPlace = new Map(), origin = null) {
  let score = 0;
  const reasons = [];
  const interestId = normalizedOptions(preferences.interests)
    .find((id) => matchesInterest(place, id));

  if (interestId) {
    score += 3;
    reasons.push(`Because you like ${INTEREST_RULES[interestId].label}`);
  }

  const budget = String(preferences.budget || '').trim().toLowerCase();
  if (budget && normalizedOptions(place.budget_options).includes(budget)) {
    score += 2;
    reasons.push(`Fits your ${preferences.budget} budget`);
  }

  const groupSize = String(preferences.group_size || '').trim().toLowerCase();
  if (groupSize && normalizedOptions(place.group_size_options).includes(groupSize)) {
    score += 1;
    reasons.push(`Works well for ${preferences.group_size.toLowerCase()}`);
  }

  const timeAvailable = String(preferences.time_available || '').trim().toLowerCase();
  if (timeAvailable && normalizedOptions(place.time_options).includes(timeAvailable)) {
    score += 1;
    reasons.push(`Fits a ${preferences.time_available.toLowerCase()} visit`);
  }

  const placeId = String(place.id);
  const aggregateRating = Number(ratingsByPlace.has(placeId)
    ? ratingsByPlace.get(placeId)
    : place.average_rating);
  const reviewCount = Number(place.review_count) || 0;
  const averageRating = reviewCount > 0 && Number.isFinite(aggregateRating) && aggregateRating > 0
    ? aggregateRating
    : null;
  if (averageRating !== null && averageRating > 4) {
    const ratingPoints = Math.min(2, Math.floor((averageRating - 4) * 2 + 1e-9));
    score += ratingPoints;
    if (ratingPoints > 0) reasons.push('Top rated by visitors');
  }

  if (validKaliboPoint(origin) && validKaliboPoint(place)) {
    const distance = distanceKm(origin, place);
    const locationBoost = Math.max(0, 0.5 * (1 - distance / 20));
    if (locationBoost > 0) {
      score += locationBoost;
      reasons.push('Near your location');
    }
  }

  return {
    ...place,
    average_rating: averageRating,
    review_count: reviewCount,
    score: Math.round(score * 100) / 100,
    reason: reasons[0] || 'Popular with visitors',
  };
}

function recommendDestinations(places, preferences = {}, ratingsByPlace = new Map(), origin = null, limit = 10) {
  return [...places]
    .map((place) => calculateRecommendation(place, preferences, ratingsByPlace, origin))
    .sort((first, second) => second.score - first.score
      || (second.average_rating || 0) - (first.average_rating || 0)
      || String(first.name || '').localeCompare(String(second.name || '')))
    .slice(0, limit);
}

module.exports = {
  calculateRecommendation,
  hasUserPreferences,
  isKaliboPoint: validKaliboPoint,
  recommendDestinations,
};
