function reviewerName(user) {
  const metadata = user?.user_metadata || {};
  return metadata.full_name || metadata.name || metadata.username || 'Traveler';
}

function formatPublicReview(review, user) {
  return {
    id: review.id,
    destination_id: review.destination_id,
    user_id: review.user_id,
    rating: review.rating,
    comment: review.comment,
    created_at: review.created_at,
    user_name: reviewerName(user),
  };
}

function formatAdminReview(review, user, destinationName) {
  return {
    ...review,
    destination_name: destinationName || 'Unknown destination',
    user_name: reviewerName(user),
    user_email: user?.email || null,
  };
}

module.exports = { formatAdminReview, formatPublicReview };
