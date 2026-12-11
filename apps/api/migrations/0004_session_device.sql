-- Active sessions list in Settings. A short label such as "Firefox on Windows",
-- derived from the User-Agent at sign-in. The raw User-Agent and the IP address
-- are deliberately not stored. Sessions from before this column show as "Unknown device".
ALTER TABLE sessions ADD COLUMN device text CHECK (char_length(device) <= 64);
