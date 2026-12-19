-- Since when a volume's server is known to have it (ADR 0038, section 1, #732): the agent then
-- creates nothing in its place, and a deployment that finds it gone says so instead of starting
-- the application on an empty one. Null until the server said so, which the next deployment asks.
ALTER TABLE volumes ADD COLUMN made_at timestamptz(6);
