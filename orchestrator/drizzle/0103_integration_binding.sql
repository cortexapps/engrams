CREATE TABLE integration_binding (
  id text PRIMARY KEY,
  connection_id text NOT NULL REFERENCES integration_connection(id) ON DELETE RESTRICT,
  endpoint text NOT NULL CHECK (endpoint IN ('api', 'mcp')),
  owner_kind text NOT NULL CHECK (owner_kind IN ('org', 'user')),
  owner_id text NOT NULL CHECK (owner_id <> ''),
  resource text NOT NULL CHECK (resource <> ''),
  issuer text NOT NULL CHECK (issuer <> ''),
  method text NOT NULL CHECK (method IN ('authorization_code', 'client_credentials')),
  scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array'),
  revision text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoking')),
  CONSTRAINT binding_organization CHECK (owner_kind <> 'org' OR owner_id = connection_id),
  CONSTRAINT binding_method CHECK (owner_kind <> 'user' OR method = 'authorization_code'),
  CONSTRAINT binding_owner UNIQUE (connection_id, endpoint, owner_kind, owner_id)
);
