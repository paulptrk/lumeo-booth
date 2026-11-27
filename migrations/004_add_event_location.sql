-- where the event happens (address or venue). nullable on purpose: this only adds
-- a column, so old code and old rows keep working (the "expand" step)
ALTER TABLE bookings
  ADD COLUMN event_location TEXT
    CONSTRAINT bookings_event_location_length CHECK (event_location IS NULL OR char_length(event_location) <= 200);
