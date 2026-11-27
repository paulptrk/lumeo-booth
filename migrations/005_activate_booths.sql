-- the ipad, 360 and mirror booths can be booked now. the seed already inserts them
-- as active, this switches them on in databases that were seeded before
UPDATE booths SET active = true
WHERE id IN ('booth_ipad_01', 'booth_360_01', 'booth_mirror_01');
