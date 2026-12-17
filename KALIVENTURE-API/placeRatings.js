async function loadPlaceReviewRatings(supabase) {
  const reviews = [];
  const pageSize = 5000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('place_reviews')
      .select('id, destination_id, rating')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    reviews.push(...(data || []));
    if (!data || data.length < pageSize) break;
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

module.exports = { loadPlaceReviewRatings, mergePlaceRatings };
