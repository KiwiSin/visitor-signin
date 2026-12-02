-- Plans: 'visitor' = reception sign-in only; 'site' = visitors plus staff in/out, the staff
-- phone app and roll call for everyone. Businesses that already exist keep everything ('site').
ALTER TABLE businesses ADD COLUMN plan text NOT NULL DEFAULT 'site' CHECK (plan IN ('visitor', 'site'));
