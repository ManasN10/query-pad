CREATE TABLE app_user (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  github_id   bigint UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE doc (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  owner_id    text NOT NULL REFERENCES app_user (id),
  last_seq    bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE doc_member (
  doc_id   text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  user_id  text NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  role     text NOT NULL CHECK (role IN ('OWNER', 'EDITOR', 'VIEWER')),
  PRIMARY KEY (doc_id, user_id)
);
CREATE INDEX ON doc_member (user_id);

CREATE TABLE share_link (
  token_hash  text PRIMARY KEY,
  doc_id      text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('EDITOR', 'VIEWER')),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX ON share_link (doc_id);

CREATE TABLE doc_update (
  doc_id      text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  seq         bigint NOT NULL,
  client_id   text NOT NULL,
  client_seq  bigint NOT NULL,
  update      bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, seq),
  UNIQUE (doc_id, client_id, client_seq)
);

-- Only verified snapshots are ever loaded.
CREATE TABLE doc_snapshot (
  doc_id    text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  seq       bigint NOT NULL,
  state     bytea NOT NULL,
  verified  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (doc_id, seq)
);

CREATE TABLE doc_file (
  id          text PRIMARY KEY,
  doc_id      text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  table_name  text NOT NULL,
  format      text NOT NULL CHECK (format IN ('csv', 'parquet')),
  bytes       bigint NOT NULL,
  path        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_id, table_name)
);

CREATE TABLE run (
  id           text PRIMARY KEY,
  doc_id       text NOT NULL REFERENCES doc (id) ON DELETE CASCADE,
  cell_id      text NOT NULL,
  sql          text NOT NULL,
  source_hash  text NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  error        text,
  rows         integer,
  ms           integer,
  result_path  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  expires_at   timestamptz
);
CREATE INDEX ON run (created_at) WHERE status = 'queued';
CREATE INDEX ON run (doc_id);

-- The role someone has right now, through membership or a share link that hasn't expired.
CREATE FUNCTION doc_role(p_doc text, p_user text, p_link text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT role FROM (
    SELECT role FROM doc_member WHERE doc_id = p_doc AND user_id = p_user
    UNION ALL
    SELECT role FROM share_link WHERE doc_id = p_doc AND token_hash = p_link AND expires_at > now()
  ) found
  ORDER BY array_position(ARRAY['OWNER', 'EDITOR', 'VIEWER'], role)
  LIMIT 1
$$;

-- Saves a batch of edits in one round trip. Locking the doc row hands out sequence numbers in
-- commit order with no gaps, even with two servers writing. The role is checked for every edit,
-- and an edit that was already saved returns its old number instead of being saved twice.
CREATE FUNCTION append_updates(
  p_doc text, p_clients text[], p_client_seqs bigint[], p_users text[], p_links text[],
  p_updates bytea[], p_trusted boolean
) RETURNS TABLE (idx integer, seq bigint, status text)
LANGUAGE plpgsql AS $$
DECLARE
  v_last bigint;
  v_start bigint;
  v_role text;
BEGIN
  SELECT d.last_seq INTO v_last FROM doc d WHERE d.id = p_doc FOR UPDATE;
  v_start := v_last;
  FOR i IN 1 .. cardinality(p_clients) LOOP
    idx := i - 1;
    SELECT u.seq INTO seq FROM doc_update u
      WHERE u.doc_id = p_doc AND u.client_id = p_clients[i] AND u.client_seq = p_client_seqs[i];
    IF FOUND THEN
      status := 'duplicate';
    ELSE
      v_role := CASE WHEN p_trusted THEN 'OWNER' ELSE doc_role(p_doc, p_users[i], p_links[i]) END;
      IF v_last IS NULL OR v_role IS NULL OR v_role = 'VIEWER' THEN
        seq := NULL;
        status := 'forbidden';
      ELSE
        v_last := v_last + 1;
        INSERT INTO doc_update (doc_id, seq, client_id, client_seq, update)
          VALUES (p_doc, v_last, p_clients[i], p_client_seqs[i], p_updates[i]);
        seq := v_last;
        status := 'new';
      END IF;
    END IF;
    RETURN NEXT;
  END LOOP;
  IF v_last IS DISTINCT FROM v_start THEN
    UPDATE doc SET last_seq = v_last WHERE id = p_doc;
  END IF;
END
$$;
