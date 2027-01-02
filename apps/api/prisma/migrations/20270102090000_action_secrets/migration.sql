-- Whether an action's encrypted payload still holds a secret, which leaves it once the action is
-- over (SPEC section 9). True for the actions of before: what they hold is not known, so each is
-- read once, by the control plane, which alone can decrypt it. Also true for whatever an earlier
-- release inserts while it still runs.
ALTER TABLE agent_actions ADD COLUMN holds_secrets boolean NOT NULL DEFAULT true;

-- Few rows hold one at any time, once those of before were read.
CREATE INDEX agent_actions_holding_secrets_idx ON agent_actions (organization_id, id)
  WHERE holds_secrets;
