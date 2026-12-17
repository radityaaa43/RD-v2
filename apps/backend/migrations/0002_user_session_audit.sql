-- Users, Business Roles, server-side sessions and the audit log (#73, spec §3.4, §6.5).
CREATE TABLE app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL, -- Argon2id, PHC string
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX app_user_page ON app_user (created_at, id);

CREATE TABLE user_role (
  user_id uuid NOT NULL REFERENCES app_user ON DELETE CASCADE,
  role text NOT NULL,
  PRIMARY KEY (user_id, role)
);

CREATE TABLE user_session (
  token_hash text PRIMARY KEY, -- SHA-256 of the cookie value; the token itself is never stored
  user_id uuid NOT NULL REFERENCES app_user ON DELETE CASCADE,
  csrf_token text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX user_session_user ON user_session (user_id);

CREATE TABLE audit_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES app_user,
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'refused')),
  target text,
  correlation_id text NOT NULL
);

CREATE INDEX audit_event_page ON audit_event (at, id);
