-- "Keep me signed in". Remembered sessions slide for SESSION_TTL_DAYS; others for
-- SESSION_SHORT_TTL_HOURS and use a browser-session cookie. Sessions that existed
-- before this column were all long-lived, so they default to remembered.
ALTER TABLE sessions ADD COLUMN remember boolean NOT NULL DEFAULT true;
