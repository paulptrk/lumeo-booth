-- charge keys now have a random part, so the unique key no longer stops a second
-- deposit charge for the same booking. this does. (a refund's key is still made
-- from its charge's key, so there's still one refund per charge)
CREATE UNIQUE INDEX payments_one_charge_per_booking ON payments (booking_id) WHERE kind = 'charge';
