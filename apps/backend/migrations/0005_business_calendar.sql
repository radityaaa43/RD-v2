-- The Business Calendar (#85, spec §7.9). BI's maker proposes a change; BI's checker approves it into a new version.
CREATE TABLE calendar_change (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal jsonb NOT NULL, -- { businessDays, holidays }; the effective date is set on approval, never by the maker
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  version integer, -- the version its approval created
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK ((status = 'pending') = (checker_id IS NULL)),
  CHECK ((status = 'approved') = (version IS NOT NULL))
);

CREATE INDEX calendar_change_page ON calendar_change (created_at, id);

-- Every version this Organization holds: approved here on BI, received or fetched from BI on a bank. A version is the
-- calendar.version payload as BI sent it, so every Organization computes with the same bytes.
CREATE TABLE calendar_version (
  version integer PRIMARY KEY,
  calendar jsonb NOT NULL,
  held_since timestamptz NOT NULL DEFAULT now(),
  CHECK ((calendar->>'version')::integer = version)
);

-- Historical versions stay available for audit and recalculation: a version is never changed or removed.
CREATE FUNCTION refuse_calendar_version_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a Business Calendar version is never changed or removed';
END $$;

CREATE TRIGGER calendar_version_immutable BEFORE UPDATE OR DELETE ON calendar_version
  FOR EACH ROW EXECUTE FUNCTION refuse_calendar_version_change();
CREATE TRIGGER calendar_version_not_truncated BEFORE TRUNCATE ON calendar_version
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_calendar_version_change();

-- On BI: the banks that stored a version and acknowledged it with calendar.acknowledgement.
CREATE TABLE calendar_acknowledgement (
  version integer NOT NULL REFERENCES calendar_version,
  organization_id text NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, organization_id)
);
