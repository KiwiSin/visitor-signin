-- "Also admin of": an admin (usually a Host Admin) can look after other businesses as their
-- business manager / point of contact. They can manage those businesses and are shown to
-- that business's admins in Settings › Admin users.
CREATE TABLE IF NOT EXISTS admin_business_links (
  admin_id    int NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  business_id int NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  contact     boolean NOT NULL DEFAULT true,   -- shown to the business as their point of contact
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_id, business_id)
);
CREATE INDEX IF NOT EXISTS admin_business_links_business ON admin_business_links (business_id);
