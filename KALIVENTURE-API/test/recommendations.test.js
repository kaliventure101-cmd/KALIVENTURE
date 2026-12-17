const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRecommendation, hasUserPreferences, recommendDestinations } = require('../recommendationEngine');

const place = {
  id: 'one',
  name: 'Kalibo Nature Park',
  category: 'Nature Park',
  latitude: 11.70,
  longitude: 122.36,
  budget_options: ['Budget'],
  group_size_options: ['Family'],
  time_options: ['Half day'],
  rating: 4.2,
  review_count: 3,
};

test('scores interest, budget, group, time, rating, and nearby matches', () => {
  const result = calculateRecommendation(
    place,
    { interests: ['nature'], budget: 'Budget', group_size: 'Family', time_available: 'Half day' },
    new Map([['one', 4.5]]),
    { latitude: 11.70, longitude: 122.36 },
  );

  assert.equal(result.score, 8.5);
  assert.equal(result.average_rating, 4.5);
  assert.equal(result.review_count, 3);
  assert.equal(result.reason, 'Because you like Nature');
});

test('does not award trip-style points when destination metadata does not match', () => {
  const result = calculateRecommendation(place, {
    interests: [],
    budget: 'Flexible',
    group_size: 'Solo',
    time_available: 'Full day',
  });

  assert.equal(result.score, 0);
  assert.equal(result.reason, 'Popular with visitors');
});

test('does not treat a legacy saved rating as a review aggregate', () => {
  const result = calculateRecommendation({ ...place, rating: 4.5, review_count: 0 }, {}, new Map());
  assert.equal(result.score, 0);
  assert.equal(result.average_rating, null);
  assert.equal(result.review_count, 0);
});

test('does not apply the proximity boost outside Kalibo', () => {
  const outsideKalibo = { latitude: 40.7, longitude: -74 };
  const result = calculateRecommendation(
    { ...place, latitude: outsideKalibo.latitude, longitude: outsideKalibo.longitude },
    {},
    new Map(),
    outsideKalibo,
  );
  assert.equal(result.score, 0);
});

test('returns the requested number of highest-scoring places in stable order', () => {
  const places = Array.from({ length: 12 }, (_, index) => ({
    ...place,
    id: String(index),
    name: `Place ${index}`,
    category: index === 11 ? 'Nature' : 'Restaurant',
    rating: 4 + index / 10,
  }));
  const result = recommendDestinations(places, { interests: ['nature'] }, new Map(), null, 10);

  assert.equal(result.length, 10);
  assert.equal(result[0].id, '11');
  assert.ok(result[0].score > result[1].score);
});

test('different users with different interests get different ordered recommendations', () => {
  const accountA = { interests: ['nature'] };
  const accountB = { interests: ['cafes'] };
  const places = [
    { ...place, id: 'nature', name: 'Kalibo Nature Park', category: 'Nature Park', average_rating: 4.2 },
    { ...place, id: 'cafe', name: 'Kalibo Coffee House', category: 'Cafe', average_rating: 4.2 },
    { ...place, id: 'culture', name: 'Akean Museum', category: 'Culture', average_rating: 4.2 },
  ];
  const natureList = recommendDestinations(places, accountA, new Map(), null, 2);
  const cafeList = recommendDestinations(places, accountB, new Map(), null, 2);

  assert.equal(natureList[0].id, 'nature');
  assert.equal(cafeList[0].id, 'cafe');
  assert.notDeepEqual(
    natureList.map((item) => item.id).sort(),
    cafeList.map((item) => item.id).sort(),
  );
  assert.equal(natureList[0].reason, 'Because you like Nature');
  assert.equal(cafeList[0].reason, 'Because you like Cafes');
});

test('does not consider an empty preference profile personalized', () => {
  assert.equal(hasUserPreferences({ interests: [], budget: '', group_size: '', time_available: '' }), false);
  assert.equal(hasUserPreferences({ interests: ['nature'] }), true);
  assert.equal(hasUserPreferences({ interests: [], budget: 'Budget' }), true);
});
