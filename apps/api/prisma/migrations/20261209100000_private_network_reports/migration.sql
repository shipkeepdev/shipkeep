-- What a node says of its private network (ADR 0034), from its Hello and its state reports: the
-- version of the private network set it applied, 0 for none, and why it cannot serve a routed
-- network yet, a fixed text of the agent's, empty when it can. NULL until its first report.
ALTER TABLE nodes ADD COLUMN private_network_version bigint NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD CONSTRAINT nodes_private_network_version_check CHECK (private_network_version >= 0);
ALTER TABLE nodes ADD COLUMN private_network_unready varchar(200);
-- Printable ASCII only: the control plane records a placeholder for anything else.
ALTER TABLE nodes ADD CONSTRAINT nodes_private_network_unready_check
  CHECK (private_network_unready ~ '^[ -~]*$');
