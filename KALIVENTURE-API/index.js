require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const cors = require('cors');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { hasUserPreferences, recommendDestinations } = require('./recommendationEngine');
const { publicDestinationImageUrl } = require('./destinationImageUrl');
const { getDirections } = require('./directionsService');
const { formatAdminReview, formatPublicReview } = require('./reviewerData');
const {
  isMissingHiddenColumn,
  loadAdminPlaceReviewSummaries,
  loadPlaceReviewRatings,
  mergePlaceRatings,
} = require('./placeRatings');

const { SUPABASE_URL, SUPABASE_SECRET_KEY, PORT = 4000 } = process.env;
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in KALIVENTURE-API/.env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use((error, _request, response, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return response.status(400).json({ error: 'Invalid JSON request body.' });
  }
  return next(error);
});

const KALIBO_BOUNDS = { south: 11.6568013, west: 122.3377382, north: 11.8739475, east: 122.5304874 };

async function loadReviewUserData(userIds, includeEmail = false) {
  const usersById = new Map();
  const ids = new Set(userIds.filter(Boolean).map(String));
  if (!ids.size) return usersById;

  let page = 1;
  const perPage = 1000;
  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    (data?.users || []).forEach((user) => {
      if (!ids.has(String(user.id))) return;
      usersById.set(String(user.id), {
        user_metadata: user.user_metadata,
        ...(includeEmail ? { email: user.email || null } : {}),
      });
    });
    const users = data?.users || [];
    if (users.length < perPage || page * perPage >= (data?.total || 0)) break;
    page += 1;
  }
  return usersById;
}

async function loadPublicReviewRows(destinationId) {
  const pageSize = 1000;
  const reviews = [];
  for (let offset = 0; ; offset += pageSize) {
    const makeQuery = (filterHidden) => {
      let query = supabase
        .from('place_reviews')
        .select('id, destination_id, user_id, rating, comment, created_at')
        .eq('destination_id', destinationId);
      if (filterHidden) query = query.eq('is_hidden', false);
      return query
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(offset, offset + pageSize - 1);
    };

    let result = await makeQuery(true);
    if (isMissingHiddenColumn(result.error)) result = await makeQuery(false);
    if (result.error) throw result.error;
    reviews.push(...(result.data || []));
    if (!result.data || result.data.length < pageSize) break;
  }
  return reviews;
}

async function loadAdminReviewPage(destinationId, offset, pageSize) {
  const makeQuery = (includeHiddenColumn) => supabase
    .from('place_reviews')
    .select(
      `id, destination_id, user_id, rating, comment, created_at${includeHiddenColumn ? ', is_hidden' : ''}`,
      { count: 'exact' },
    )
    .eq('destination_id', destinationId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + pageSize - 1);

  let result = await makeQuery(true);
  if (isMissingHiddenColumn(result.error)) result = await makeQuery(false);
  if (result.error) throw result.error;
  return result;
}

function insideKalibo(latitude, longitude) {
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude >= KALIBO_BOUNDS.south && latitude <= KALIBO_BOUNDS.north
    && longitude >= KALIBO_BOUNDS.west && longitude <= KALIBO_BOUNDS.east;
}

async function geocodeKalibo(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&bounded=1&viewbox=${KALIBO_BOUNDS.west},${KALIBO_BOUNDS.north},${KALIBO_BOUNDS.east},${KALIBO_BOUNDS.south}&q=${encodeURIComponent(`${query}, Kalibo, Aklan`)}`;
  const response = await fetch(url, { headers: { 'User-Agent': 'Kaliventure/1.0 contact@kaliventure.local' } });
  if (!response.ok) return null;
  const result = (await response.json())[0];
  const latitude = Number(result?.lat);
  const longitude = Number(result?.lon);
  return insideKalibo(latitude, longitude) ? { address: result.display_name, latitude, longitude } : null;
}

async function requireUser(request, response, next) {
  const authorization = request.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return response.status(401).json({ error: 'Sign in is required.' });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return response.status(401).json({ error: 'Your session is invalid or expired.' });
  request.currentUser = data.user;
  return next();
}

app.get('/health', async (_request, response) => {
  const { error } = await supabase.from('destinations').select('id', { head: true }).limit(1);
  if (error) {
    console.error('API health check could not reach Supabase.', { code: error.code || null });
    return response.status(503).json({ ok: false, database: 'unavailable' });
  }
  return response.json({ ok: true, database: 'connected' });
});

app.post('/api/directions', requireUser, async (request, response) => {
  const { mode, waypoints } = request.body || {};
  if (!['drive', 'walk'].includes(mode)) {
    return response.status(400).json({ error: 'Choose drive or walk routing.' });
  }
  if (!Array.isArray(waypoints) || waypoints.length < 2 || waypoints.length > 50) {
    return response.status(400).json({ error: 'A route must include between two and fifty places.' });
  }
  const normalizedWaypoints = waypoints.map((point) => ({
    latitude: Number(point?.latitude),
    longitude: Number(point?.longitude),
  }));
  if (normalizedWaypoints.some((point) => !insideKalibo(point.latitude, point.longitude))) {
    return response.status(400).json({ error: 'All route points must be inside Kalibo.' });
  }
  const apiKey = process.env.OPENROUTESERVICE_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV !== 'production') {
      console.warn('Directions are unavailable: OPENROUTESERVICE_API_KEY is not configured.');
    }
    return response.status(503).json({ error: 'Routing is temporarily unavailable.' });
  }

  try {
    const directions = await getDirections(normalizedWaypoints, mode, apiKey);
    return response.json(directions);
  } catch (error) {
    console.error('Road directions request failed.', { status: error.status || null, message: error.message });
    if (process.env.NODE_ENV !== 'production') {
      console.warn('Road routing response details.', {
        url: error.url || null,
        status: error.status || null,
        contentType: error.contentType || null,
        body: error.body || null,
      });
    }
    const status = error.status === 403 || error.status === 429 || error.status === 503
      ? 503
      : error.status === 504 ? 504 : 502;
    return response.status(status).json({ error: status === 503 ? 'Routing is temporarily unavailable.' : 'Could not calculate directions.' });
  }
});

app.post('/api/unanswered-questions', requireUser, async (request, response) => {
  const question = request.body?.question;
  if (typeof question !== 'string' || !question.trim() || question.length > 1000) {
    return response.status(400).json({ error: 'Enter an unanswered question up to 1000 characters.' });
  }
  const { error } = await supabase.from('unanswered_questions').insert({
    user_id: request.currentUser.id,
    question: question.trim(),
  });
  if (error) {
    console.error('Could not save an unanswered chatbot question.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not save this unanswered question.' });
  }
  return response.status(201).json({ ok: true });
});

app.get('/recommendations', requireUser, async (request, response) => {
  const { user_id: userId, latitude, longitude } = request.query;
  if (!userId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(userId)) {
    return response.status(400).json({ error: 'A valid user_id is required.' });
  }
  if (userId !== request.currentUser.id) {
    return response.status(403).json({ error: 'You can only load recommendations for your own account.' });
  }

  let origin = null;
  if (latitude !== undefined || longitude !== undefined) {
    const numericLatitude = Number(latitude);
    const numericLongitude = Number(longitude);
    if (!insideKalibo(numericLatitude, numericLongitude)) {
      return response.status(400).json({ error: 'Location must be inside Kalibo.' });
    }
    origin = { latitude: numericLatitude, longitude: numericLongitude };
  }

  const [{ data: interests, error: interestsError }, { data: tripPreferences, error: tripError }] = await Promise.all([
    supabase.from('preferences').select('category_id').eq('user_id', userId),
    supabase.from('user_trip_preferences').select('budget, group_size, time_available').eq('user_id', userId).maybeSingle(),
  ]);
  if (interestsError || tripError) {
    return response.status(500).json({ error: 'Could not load preferences. Apply the preferences database migration and try again.' });
  }

  const preferences = {
    interests: (interests || []).map((item) => item.category_id),
    budget: tripPreferences?.budget || '',
    group_size: tripPreferences?.group_size || '',
    time_available: tripPreferences?.time_available || '',
  };
  const hasPreferences = hasUserPreferences(preferences);
  if (!hasPreferences) {
    return response.json({ recommendations: [], fallback: false, hasPreferences: false });
  }

  const places = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('destinations')
      .select('id, name, category, distance, address, latitude, longitude, description, image_url, rating, reviews, average_rating, review_count, budget_options, group_size_options, time_options')
      .eq('is_published', true)
      .range(offset, offset + pageSize - 1);
    if (error) return response.status(500).json({ error: 'Could not load recommendations. Apply the recommendations database migration and try again.' });
    places.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }

  let ratedPlaces;
  try {
    ratedPlaces = mergePlaceRatings(places, await loadPlaceReviewRatings(supabase));
  } catch (error) {
    console.error('Could not load destination review ratings.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load destination ratings.' });
  }
  const ratingsByPlace = new Map(ratedPlaces.map((place) => [String(place.id), Number(place.average_rating)]));

  const recommendations = recommendDestinations(
    ratedPlaces,
    preferences,
    ratingsByPlace,
    origin,
    10,
  );
  return response.json({
    recommendations: recommendations.map((place) => ({
      ...place,
      image_url: publicDestinationImageUrl(place.image_url, SUPABASE_URL),
    })),
    fallback: !hasPreferences,
    hasPreferences,
  });
});

app.get('/api/places', async (_request, response) => {
  const places = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('destinations')
      .select('id, name, category, distance, address, latitude, longitude, description, image_url, rating, reviews, created_at')
      .eq('is_published', true)
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) {
      console.error('Could not load destinations from Supabase.', { code: error.code, message: error.message });
      return response.status(500).json({ error: 'Could not load destinations.' });
    }
    places.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }
  try {
    const ratedPlaces = mergePlaceRatings(places, await loadPlaceReviewRatings(supabase));
    return response.json(ratedPlaces.map((place) => ({
      ...place,
      image_url: publicDestinationImageUrl(place.image_url, SUPABASE_URL),
    })));
  } catch (error) {
    console.error('Could not load destination review ratings.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load destination ratings.' });
  }
});

app.get('/api/reviews/:destinationId', async (request, response) => {
  try {
    const reviews = await loadPublicReviewRows(request.params.destinationId);
    const reviewUsers = await loadReviewUserData(reviews.map((review) => review.user_id));
    return response.json(reviews.map((review) => (
      formatPublicReview(review, reviewUsers.get(String(review.user_id)))
    )));
  } catch (error) {
    console.error('Could not load public place reviews.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load reviews.' });
  }
});

app.post('/api/reviews', requireUser, async (request, response) => {
  const { destination_id: destinationId, rating, comment } = request.body || {};
  const numericRating = Number(rating);
  if (!destinationId || !Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5 || typeof comment !== 'string' || !comment.trim() || comment.length > 1000) {
    return response.status(400).json({ error: 'Choose a rating and write a comment.' });
  }
  const { data, error } = await supabase.from('place_reviews').insert({
    destination_id: destinationId,
    user_id: request.currentUser.id,
    rating: numericRating,
    comment: comment.trim(),
  }).select('id').single();
  if (error) {
    console.error('Could not save place review to Supabase.', {
      code: error.code,
      message: error.message,
      hint: error.hint,
    });
    const missingReviewsTable = error.code === 'PGRST205' || error.code === '42P01';
    return response.status(500).json({
      error: missingReviewsTable
        ? 'The place_reviews table is missing. Run supabase-migration.sql in the Supabase SQL Editor.'
        : 'Could not save your review. Check the API server logs for the database error.',
    });
  }
  const { data: publicReview, error: publicReviewError } = await supabase
    .from('place_reviews')
    .select('id, destination_id, user_id, rating, comment, created_at')
    .eq('id', data.id)
    .single();
  if (publicReviewError) {
    console.error('Could not load the newly submitted public review.', {
      code: publicReviewError.code,
      message: publicReviewError.message,
    });
    return response.status(500).json({ error: 'Your review was saved, but could not be displayed yet.' });
  }
  return response.status(201).json({ review: formatPublicReview(publicReview, request.currentUser) });
});

async function requireAdmin(request, response, next) {
  const authorization = request.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return response.status(401).json({ error: 'Sign in is required.' });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return response.status(401).json({ error: 'Your session is invalid or expired.' });
  if (data.user.app_metadata?.role !== 'admin') return response.status(403).json({ error: 'Admin access is required.' });
  request.adminUser = data.user;
  return next();
}

async function lookupDestinationCategory(name) {
  return supabase.from('categories').select('name').eq('name', name).maybeSingle();
}

async function loadAllAdminUsers() {
  const users = [];
  let page = 1;
  while (page <= 100) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 100 });
    if (error) return { users: null, error };
    const pageUsers = data?.users || [];
    users.push(...pageUsers);
    if (!pageUsers.length || (data.lastPage && page >= data.lastPage) || pageUsers.length < 100) break;
    page += 1;
  }
  return { users, error: null };
}

app.get('/api/admin/categories', requireAdmin, async (_request, response) => {
  const { data, error } = await supabase
    .from('categories')
    .select('name')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true });
  if (error) {
    console.error('Could not load destination categories.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load destination categories. Apply the destination categories migration.' });
  }
  return response.json({ categories: data || [] });
});

app.get('/api/admin/reviews', requireAdmin, async (request, response) => {
  const destinationId = request.query.destination_id;
  if (!destinationId) {
    try {
      const places = await loadAdminPlaceReviewSummaries(supabase);
      return response.json({
        places,
        reviewTotal: places.reduce((total, place) => total + place.review_count, 0),
      });
    } catch (error) {
      console.error('Could not load admin place review summaries.', { code: error.code, message: error.message });
      const errorCode = /^[A-Z0-9]+$/.test(String(error.code || '')) ? error.code : 'unknown';
      return response.status(500).json({
        error: `Could not load place reviews (API error ${errorCode}).`,
      });
    }
  }

  const offset = Number.parseInt(request.query.offset || '0', 10);
  if (!Number.isInteger(offset) || offset < 0) {
    return response.status(400).json({ error: 'Review offset is invalid.' });
  }
  const pageSize = 20;
  let reviewPage;
  try {
    reviewPage = await loadAdminReviewPage(destinationId, offset, pageSize);
  } catch (error) {
    console.error('Could not load a destination review page.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load place reviews.' });
  }
  const { data: reviews, count } = reviewPage;

  let reviewUsers = new Map();
  try {
    reviewUsers = await loadReviewUserData((reviews || []).map((review) => review.user_id), true);
  } catch (_error) {
    return response.status(500).json({ error: 'Could not load review user names.' });
  }
  return response.json({
    reviews: (reviews || []).map((review) => formatAdminReview(
      { ...review, is_hidden: Boolean(review.is_hidden) },
      reviewUsers.get(String(review.user_id)),
      '',
    )),
    total: count || 0,
    hasMore: offset + (reviews || []).length < (count || 0),
  });
});

app.get('/api/admin/dashboard', requireAdmin, async (_request, response) => {
  const [destinationsResult, favoritesResult, eventsResult, questionsResult, adminUsersResult] = await Promise.all([
    supabase.from('destinations').select('id', { count: 'exact', head: true }),
    supabase.from('favorites').select('destination_id', { count: 'exact', head: true }),
    supabase.from('events').select('event_id', { count: 'exact', head: true }),
    supabase.from('unanswered_questions').select('id', { count: 'exact', head: true }),
    loadAllAdminUsers(),
  ]);
  const failedQuery = [
    destinationsResult,
    favoritesResult,
    eventsResult,
    questionsResult,
  ].find((result) => result.error);
  if (failedQuery || adminUsersResult.error) {
    const failedError = failedQuery?.error || adminUsersResult.error;
    console.error('Could not load admin dashboard statistics.', {
      code: failedError.code,
      message: failedError.message,
    });
    return response.status(500).json({ error: 'Could not load dashboard statistics. Check that the database migrations are applied.' });
  }

  const ratings = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('place_reviews')
      .select('rating')
      .range(offset, offset + pageSize - 1);
    if (error) {
      console.error('Could not load admin review statistics.', { code: error.code, message: error.message });
      return response.status(500).json({ error: 'Could not load dashboard review statistics.' });
    }
    ratings.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }

  const totalRating = ratings.reduce((sum, review) => sum + Number(review.rating || 0), 0);
  return response.json({
    users: adminUsersResult.users.length,
    destinations: destinationsResult.count || 0,
    reviews: ratings.length,
    averageRating: ratings.length ? totalRating / ratings.length : 0,
    lowRatedReviews: ratings.filter((review) => Number(review.rating) <= 2).length,
    wishlistSaves: favoritesResult.count || 0,
    events: eventsResult.count || 0,
    unansweredQuestions: questionsResult.count || 0,
  });
});

app.get('/api/admin/unanswered-questions', requireAdmin, async (_request, response) => {
  const questions = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('unanswered_questions')
      .select('id, user_id, question, created_at')
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) return response.status(500).json({ error: 'Could not load unanswered chatbot questions.' });
    questions.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }
  return response.json({ questions });
});

app.patch('/api/admin/reviews/:reviewId', requireAdmin, async (request, response) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.params.reviewId)) {
    return response.status(400).json({ error: 'Review ID is invalid.' });
  }
  const { rating, comment, action } = request.body || {};
  if (action === 'hide' || action === 'restore') {
    const { data, error } = await supabase
      .from('place_reviews')
      .update({ is_hidden: action === 'hide' })
      .eq('id', request.params.reviewId)
      .select('id, destination_id, user_id, rating, comment, created_at, is_hidden')
      .maybeSingle();
    if (isMissingHiddenColumn(error)) {
      return response.status(503).json({
        error: 'Review moderation is not configured. Apply the review moderation database migration.',
      });
    }
    if (error) return response.status(500).json({ error: 'Could not update this review.' });
    if (!data) return response.status(404).json({ error: 'Review not found.' });
    return response.json({ review: data });
  }
  const numericRating = Number(rating);
  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5
    || typeof comment !== 'string' || !comment.trim() || comment.length > 1000) {
    return response.status(400).json({ error: 'Choose a rating from 1 to 5 and enter a comment up to 1000 characters.' });
  }

  const { data, error } = await supabase
    .from('place_reviews')
    .update({ rating: numericRating, comment: comment.trim() })
    .eq('id', request.params.reviewId)
    .select('id, destination_id, user_id, rating, comment, created_at')
    .maybeSingle();
  if (error) return response.status(500).json({ error: 'Could not update this review.' });
  if (!data) return response.status(404).json({ error: 'Review not found.' });
  return response.json({ review: data });
});

app.delete('/api/admin/reviews/:reviewId', requireAdmin, async (request, response) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.params.reviewId)) {
    return response.status(400).json({ error: 'Review ID is invalid.' });
  }
  const { data, error } = await supabase
    .from('place_reviews')
    .delete()
    .eq('id', request.params.reviewId)
    .select('id');
  if (error) return response.status(500).json({ error: 'Could not delete this review.' });
  if (!data?.length) return response.status(404).json({ error: 'Review not found or it could not be deleted.' });
  return response.json({ ok: true });
});

app.get('/api/admin/users', requireAdmin, async (_request, response) => {
  const result = await loadAllAdminUsers();
  if (result.error) return response.status(500).json({ error: 'Could not load user accounts.' });
  const normalizedUsers = result.users.map((user) => ({
    id: user.id,
    email: user.email || null,
    created_at: user.created_at,
    last_sign_in_at: user.last_sign_in_at,
    email_confirmed_at: user.email_confirmed_at,
  })).sort((first, second) => new Date(second.created_at || 0) - new Date(first.created_at || 0));
  return response.json({ users: normalizedUsers, count: normalizedUsers.length, total: normalizedUsers.length, pageSize: 100 });
});

app.delete('/api/admin/users/:userId', requireAdmin, async (request, response) => {
  if (request.params.userId === request.adminUser.id) {
    return response.status(400).json({ error: 'You cannot delete the account currently running the admin dashboard.' });
  }
  const { error } = await supabase.auth.admin.deleteUser(request.params.userId);
  if (error) return response.status(500).json({ error: 'Could not delete this user account.' });
  return response.json({ ok: true });
});

app.get('/events', async (_request, response) => {
  const { data, error } = await supabase
    .from('events')
    .select('event_id, destination_id, name, description, start_date, end_date, image_url')
    .gte('end_date', new Date().toISOString())
    .order('start_date', { ascending: true });
  if (error) {
    console.error('Could not load upcoming events.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load events.' });
  }
  return response.json(data || []);
});

app.get('/events/:eventId', async (request, response) => {
  const { data, error } = await supabase
    .from('events')
    .select('event_id, destination_id, name, description, start_date, end_date, image_url')
    .eq('event_id', request.params.eventId)
    .gte('end_date', new Date().toISOString())
    .maybeSingle();
  if (error) return response.status(500).json({ error: 'Could not load this event.' });
  if (!data) return response.status(404).json({ error: 'Event not found.' });
  return response.json(data);
});

app.get('/api/admin/events', requireAdmin, async (_request, response) => {
  const events = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('events')
      .select('event_id, destination_id, name, description, start_date, end_date, image_url, created_at')
      .order('start_date', { ascending: true })
      .order('event_id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) {
      console.error('Could not load admin events.', { code: error.code, message: error.message });
      return response.status(500).json({ error: 'Could not load events.' });
    }
    events.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }
  return response.json(events);
});

app.post('/api/admin/events', requireAdmin, async (request, response) => {
  const event = {
    destination_id: request.body?.destination_id || null,
    name: String(request.body?.name || '').trim(),
    description: String(request.body?.description || '').trim(),
    start_date: request.body?.start_date,
    end_date: request.body?.end_date,
    image_url: String(request.body?.image_url || '').trim() || null,
  };
  if (!event.name || !event.start_date || !event.end_date) {
    return response.status(400).json({ error: 'Name, start date, and end date are required.' });
  }
  if (new Date(event.end_date) < new Date(event.start_date)) {
    return response.status(400).json({ error: 'The end date cannot be before the start date.' });
  }
  const { data, error } = await supabase.from('events').insert(event).select().single();
  if (error) return response.status(500).json({ error: 'Could not add this event.' });
  return response.status(201).json({ event: data });
});

app.patch('/api/admin/events/:eventId', requireAdmin, async (request, response) => {
  const allowed = ['destination_id', 'name', 'description', 'start_date', 'end_date', 'image_url'];
  const updates = {};
  allowed.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(request.body || {}, key)) {
      updates[key] = key === 'destination_id' && !request.body[key] ? null : request.body[key];
    }
  });
  if (updates.name !== undefined) updates.name = String(updates.name).trim();
  if (updates.description !== undefined) updates.description = String(updates.description).trim();
  if (updates.image_url !== undefined) updates.image_url = String(updates.image_url).trim() || null;
  if (updates.start_date && updates.end_date && new Date(updates.end_date) < new Date(updates.start_date)) {
    return response.status(400).json({ error: 'The end date cannot be before the start date.' });
  }
  const { data, error } = await supabase.from('events').update(updates).eq('event_id', request.params.eventId).select().maybeSingle();
  if (error) return response.status(500).json({ error: 'Could not update this event.' });
  if (!data) return response.status(404).json({ error: 'Event not found.' });
  return response.json({ event: data });
});

app.delete('/api/admin/events/:eventId', requireAdmin, async (request, response) => {
  const { error } = await supabase.from('events').delete().eq('event_id', request.params.eventId);
  if (error) return response.status(500).json({ error: 'Could not delete this event.' });
  return response.json({ ok: true });
});

app.get('/api/admin/places', requireAdmin, async (_request, response) => {
  const places = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('destinations')
        .select('id, name, category, distance, address, latitude, longitude, description, image_url, rating, reviews, average_rating, review_count, budget_options, group_size_options, time_options, is_published, created_at')
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) return response.status(500).json({ error: 'Could not load destinations.' });
    places.push(...(data || []));
    if (!data || data.length < pageSize) break;
    offset += pageSize;
  }
  try {
    const ratedPlaces = mergePlaceRatings(places, await loadPlaceReviewRatings(supabase));
    return response.json({
      places: ratedPlaces.map((place) => ({
        ...place,
        image_url: publicDestinationImageUrl(place.image_url, SUPABASE_URL),
      })),
    });
  } catch (error) {
    console.error('Could not load admin destination review ratings.', { code: error.code, message: error.message });
    return response.status(500).json({ error: 'Could not load destination ratings.' });
  }
});

app.post('/api/admin/places', requireAdmin, async (request, response) => {
  const { name, category, distance, address, latitude, longitude, description, image_url: imageUrl } = request.body || {};
  const budgetOptions = request.body?.budget_options ?? [];
  const groupSizeOptions = request.body?.group_size_options ?? [];
  const timeOptions = request.body?.time_options ?? [];
  if (typeof name !== 'string' || !name.trim() || typeof category !== 'string' || !category.trim()) {
    return response.status(400).json({ error: 'Place name and category are required.' });
  }
  const { data: categoryRow, error: categoryError } = await lookupDestinationCategory(category.trim());
  if (categoryError) {
    console.error('Could not validate a destination category.', { code: categoryError.code, message: categoryError.message });
    return response.status(500).json({ error: 'Could not validate the destination category.' });
  }
  if (!categoryRow) return response.status(400).json({ error: 'Choose a category from the available categories.' });
  if (name.length > 120 || category.length > 80 || (description && (typeof description !== 'string' || description.length > 2000))) {
    return response.status(400).json({ error: 'Some place details are too long.' });
  }
  if (![budgetOptions, groupSizeOptions, timeOptions].every(Array.isArray)
    || budgetOptions.some((value) => !['Budget', 'Mid-range', 'Flexible'].includes(value))
    || groupSizeOptions.some((value) => !['Solo', 'Couple', 'Family', 'Friends'].includes(value))
    || timeOptions.some((value) => !['Few hours', 'Half day', 'Full day'].includes(value))) {
    return response.status(400).json({ error: 'Budget, group size, or visit length options are invalid.' });
  }
  if (imageUrl) {
    try {
      const parsed = new URL(imageUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid URL');
    } catch (_error) {
      return response.status(400).json({ error: 'Image URL must be a valid http or https URL.' });
    }
  }

  const hasLatitude = latitude !== undefined && latitude !== null && String(latitude).trim() !== '';
  const hasLongitude = longitude !== undefined && longitude !== null && String(longitude).trim() !== '';
  if (hasLatitude !== hasLongitude) {
    return response.status(400).json({ error: 'Choose both latitude and longitude for the destination.' });
  }

  let numericLatitude = hasLatitude ? Number(latitude) : NaN;
  let numericLongitude = hasLongitude ? Number(longitude) : NaN;
  let normalizedAddress = typeof address === 'string' ? address.trim().slice(0, 240) : '';
  if (!hasLatitude) {
    const geocoded = await geocodeKalibo(normalizedAddress || name).catch(() => null);
    if (geocoded) {
      normalizedAddress = geocoded.address;
      numericLatitude = geocoded.latitude;
      numericLongitude = geocoded.longitude;
    }
  }
  if (hasLatitude && !insideKalibo(numericLatitude, numericLongitude)) {
    return response.status(400).json({ error: 'The location must be inside Kalibo, Aklan.' });
  }

  const { data, error } = await supabase.from('destinations').insert({
    name: name.trim(),
    category: category.trim(),
    distance: typeof distance === 'string' && distance.trim() ? distance.trim().slice(0, 40) : null,
    address: normalizedAddress || null,
    latitude: Number.isFinite(numericLatitude) ? numericLatitude : null,
    longitude: Number.isFinite(numericLongitude) ? numericLongitude : null,
    description: typeof description === 'string' ? description.trim() : '',
    image_url: imageUrl || null,
    budget_options: budgetOptions,
    group_size_options: groupSizeOptions,
    time_options: timeOptions,
    is_published: true,
  }).select('id, name, category, distance, address, latitude, longitude, description, image_url, rating, reviews, average_rating, review_count, budget_options, group_size_options, time_options, is_published, created_at').single();
  if (error) return response.status(500).json({ error: 'Could not save this place. Make sure the database setup SQL has been applied.' });
  return response.status(201).json({
    place: { ...data, image_url: publicDestinationImageUrl(data.image_url, SUPABASE_URL) },
  });
});

app.patch('/api/admin/places/bulk-category', requireAdmin, async (request, response) => {
  const requestedIds = request.body?.ids;
  if (!Array.isArray(requestedIds)) {
    return response.status(400).json({ error: 'Select between 1 and 200 valid destinations.' });
  }
  const placeIds = [...new Set(requestedIds)];
  const category = typeof request.body?.category === 'string' ? request.body.category.trim() : '';
  if (placeIds.length === 0 || placeIds.length > 200
    || placeIds.some((id) => typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
    return response.status(400).json({ error: 'Select between 1 and 200 valid destinations.' });
  }
  if (!category) return response.status(400).json({ error: 'Choose a category.' });
  const { data: categoryRow, error: categoryError } = await lookupDestinationCategory(category);
  if (categoryError) {
    console.error('Could not validate a bulk destination category.', { code: categoryError.code, message: categoryError.message });
    return response.status(500).json({ error: 'Could not validate the destination category.' });
  }
  if (!categoryRow) return response.status(400).json({ error: 'Choose a category from the available categories.' });

  const { data: existingPlaces, error: lookupError } = await supabase
    .from('destinations')
    .select('id')
    .in('id', placeIds);
  if (lookupError) return response.status(500).json({ error: 'Could not update the selected destinations.' });
  if ((existingPlaces || []).length !== placeIds.length) {
    return response.status(404).json({ error: 'One or more selected destinations could not be found.' });
  }
  const { data, error } = await supabase
    .from('destinations')
    .update({ category })
    .in('id', placeIds)
    .select('id, category');
  if (error) return response.status(500).json({ error: 'Could not update the selected destinations.' });
  return response.json({ places: data || [] });
});

app.patch('/api/admin/places/:placeId', requireAdmin, async (request, response) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.params.placeId)) {
    return response.status(400).json({ error: 'Destination ID is invalid.' });
  }
  const allowedFields = ['name', 'category', 'distance', 'address', 'latitude', 'longitude', 'description', 'image_url', 'budget_options', 'group_size_options', 'time_options'];
  const updates = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(request.body || {}, field)) updates[field] = request.body[field];
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'Provide at least one destination field to update.' });
  if (Object.prototype.hasOwnProperty.call(updates, 'name')
    && (typeof updates.name !== 'string' || !updates.name.trim() || updates.name.length > 120)) {
    return response.status(400).json({ error: 'Enter a destination name up to 120 characters.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'category')
    && (typeof updates.category !== 'string' || !updates.category.trim() || updates.category.length > 80)) {
    return response.status(400).json({ error: 'Enter a category up to 80 characters.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'category')) {
    updates.category = updates.category.trim();
    const { data: categoryRow, error: categoryError } = await lookupDestinationCategory(updates.category);
    if (categoryError) return response.status(500).json({ error: 'Could not validate the destination category.' });
    if (!categoryRow) return response.status(400).json({ error: 'Choose a category from the available categories.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'distance')
    && (typeof updates.distance !== 'string' || updates.distance.length > 40)) {
    return response.status(400).json({ error: 'Distance must be a text value up to 40 characters.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'address')
    && updates.address !== null && (typeof updates.address !== 'string' || updates.address.length > 240)) {
    return response.status(400).json({ error: 'Address must be a text value up to 240 characters.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'description')
    && (typeof updates.description !== 'string' || updates.description.length > 2000)) {
    return response.status(400).json({ error: 'Description must be a text value up to 2000 characters.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'budget_options')
    && (!Array.isArray(updates.budget_options) || updates.budget_options.some((value) => !['Budget', 'Mid-range', 'Flexible'].includes(value)))) {
    return response.status(400).json({ error: 'Budget options are invalid.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'group_size_options')
    && (!Array.isArray(updates.group_size_options) || updates.group_size_options.some((value) => !['Solo', 'Couple', 'Family', 'Friends'].includes(value)))) {
    return response.status(400).json({ error: 'Group size options are invalid.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'time_options')
    && (!Array.isArray(updates.time_options) || updates.time_options.some((value) => !['Few hours', 'Half day', 'Full day'].includes(value)))) {
    return response.status(400).json({ error: 'Visit length options are invalid.' });
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'image_url') && updates.image_url !== null && updates.image_url !== '') {
    try {
      const parsed = new URL(updates.image_url);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid URL');
    } catch (_error) {
      return response.status(400).json({ error: 'Image URL must be a valid http or https URL.' });
    }
  }

  const hasLatitude = Object.prototype.hasOwnProperty.call(updates, 'latitude');
  const hasLongitude = Object.prototype.hasOwnProperty.call(updates, 'longitude');
  if (hasLatitude !== hasLongitude) {
    return response.status(400).json({ error: 'Choose both latitude and longitude for the destination.' });
  }
  if (hasLatitude) {
    const latitude = Number(updates.latitude);
    const longitude = Number(updates.longitude);
    if (!insideKalibo(latitude, longitude)) {
      return response.status(400).json({ error: 'The location must be inside Kalibo, Aklan.' });
    }
    updates.latitude = latitude;
    updates.longitude = longitude;
  }
  if (typeof updates.name === 'string') updates.name = updates.name.trim();
  if (typeof updates.category === 'string') updates.category = updates.category.trim();
  if (typeof updates.distance === 'string') updates.distance = updates.distance.trim();
  if (typeof updates.address === 'string') updates.address = updates.address.trim() || null;
  if (typeof updates.description === 'string') updates.description = updates.description.trim();
  if (updates.image_url === '') updates.image_url = null;

  const { data, error } = await supabase
    .from('destinations')
    .update(updates)
    .eq('id', request.params.placeId)
    .select('id, name, category, distance, address, latitude, longitude, description, image_url, rating, reviews, average_rating, review_count, budget_options, group_size_options, time_options, is_published, created_at')
    .maybeSingle();
  if (error) return response.status(500).json({ error: 'Could not update this destination.' });
  if (!data) return response.status(404).json({ error: 'Destination not found.' });
  return response.json({
    place: { ...data, image_url: publicDestinationImageUrl(data.image_url, SUPABASE_URL) },
  });
});

app.delete('/api/admin/places/:placeId', requireAdmin, async (request, response) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.params.placeId)) {
    return response.status(400).json({ error: 'Destination ID is invalid.' });
  }
  const { data, error } = await supabase
    .from('destinations')
    .delete()
    .eq('id', request.params.placeId)
    .select('id')
    .maybeSingle();
  if (error) return response.status(500).json({ error: 'Could not delete this destination.' });
  if (!data) return response.status(404).json({ error: 'Destination not found.' });
  return response.json({ ok: true });
});

app.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`Kaliventure API listening on port ${PORT}`);
});
