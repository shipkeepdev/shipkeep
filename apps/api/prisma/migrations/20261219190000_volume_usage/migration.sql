-- What each volume held when its server last measured it, and when (ADR 0038, section 9, #732).
-- Null until the first measurement. At most 1 PiB: an agent that says more is not believed.
ALTER TABLE volumes
  ADD COLUMN used_bytes bigint CHECK (used_bytes BETWEEN 0 AND 1125899906842624),
  ADD COLUMN measured_at timestamptz(6),
  ADD CONSTRAINT volumes_measured_check CHECK ((used_bytes IS NULL) = (measured_at IS NULL));
