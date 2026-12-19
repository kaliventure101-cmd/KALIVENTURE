function isMissingHiddenColumn(error) {
  return ['42703', 'PGRST204'].includes(error?.code)
    && String(error?.message || '').includes('is_hidden');
}

async function loadVisibleReviewPage(supabase, offset, pageSize, columns) {
  let result = await supabase
    .from('place_reviews')
    .select(columns)
    .eq('is_hidden', false)
    .order('id', { ascending: true })
    .range(offset, offset + pageSize - 1);
  if (isMissingHiddenColumn(result.error)) {
    result = await supabase
      .from('place_reviews')
      .select(columns)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
  }
  if (result.error) throw result.error;
  return result.data || [];
}

async function loadPlaceReviewRatings(supabase) {
  const reviews = [];
  const pageSize = 5000;
  let offset = 0;
  while (true) {
    const data = await loadVisibleReviewPage(supabase, offset, pageSize, 'id, destination_id, rating');
    reviews.push(...data);
    if (data.length < pageSize) break;
    offset += pageSize;
  }
  return reviews;
}

function mergePlaceRatings(places, reviews) {
  const reviewsById = new Map();
  (reviews || []).forEach((review) => {
    if (review?.id != null) reviewsById.set(String(review.id), review);
  });

  const totalsByPlace = new Map();
  reviewsById.forEach((review) => {
    if (review.is_hidden === true) return;
    const rating = Number(review.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return;
    const placeId = String(review.destination_id);
    const total = totalsByPlace.get(placeId) || { sum: 0, count: 0 };
    total.sum += rating;
    total.count += 1;
    totalsByPlace.set(placeId, total);
  });

  return (places || []).map((place) => {
    const total = totalsByPlace.get(String(place.id));
    return {
      ...place,
      average_rating: total ? total.sum / total.count : 0,
      review_count: total ? total.count : 0,
    };
  });
}

async function loadAdminPlaceReviewSummaries(supabase) {
  const { data: destinations, error: destinationsError } = await supabase
    .from('destinations')
    .select('id, name, category');
  if (destinationsError) throw destinationsError;

  const summaries = new Map((destinations || []).map((place) => [String(place.id), {
    ...place,
    review_count: 0,
    average_rating: 0,
    latest_review_at: null,
    low_rating_count: 0,
    ratingTotal: 0,
  }]));

  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const data = await loadVisibleReviewPage(
      supabase,
      offset,
      pageSize,
      'id, destination_id, rating, created_at',
    );

    data.forEach((review) => {
      const summary = summaries.get(String(review.destination_id));
      const rating = Number(review.rating);
      if (!summary || !Number.isInteger(rating) || rating < 1 || rating > 5) return;

      summary.review_count += 1;
      summary.ratingTotal += rating;
      if (rating <= 2) summary.low_rating_count += 1;
      if (!summary.latest_review_at || Date.parse(review.created_at) > Date.parse(summary.latest_review_at)) {
        summary.latest_review_at = review.created_at;
      }
    });

    if (data.length < pageSize) break;
  }

  return Array.from(summaries.values()).map(({ ratingTotal, ...summary }) => ({
    ...summary,
    average_rating: summary.review_count
      ? Math.round((ratingTotal / summary.review_count) * 100) / 100
      : 0,
  }));
}

module.exports = {
  isMissingHiddenColumn,
  loadAdminPlaceReviewSummaries,
  loadPlaceReviewRatings,
  mergePlaceRatings,
};
