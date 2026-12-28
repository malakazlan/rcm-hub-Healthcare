-- owner: rcm_owner_tables
-- migrate:up
-- What the function that opens a job asks: which permissions an operation needs and what it
-- asks for besides, and whether a practice is one of the scope's firm.
GRANT SELECT (name, permissions, proof, second_person) ON platform.operation TO rcm_owner_queue;
CREATE POLICY rcm_owner_queue_select ON identity.practice FOR SELECT TO rcm_owner_queue USING (true);
GRANT SELECT (id, firm_id) ON identity.practice TO rcm_owner_queue;
-- The application finds the functions of the schema; its tables stay closed to it.
GRANT USAGE ON SCHEMA queue TO rcm_application;
-- migrate:down
