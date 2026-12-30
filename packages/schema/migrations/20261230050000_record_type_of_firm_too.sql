-- owner: rcm_owner_tables
-- migrate:up
-- Which types of record can be of a practice and also of the firm itself (LD 220): those of a
-- document, since one can be of no practice. An upload always has its practice.
ALTER TABLE audit.record_type ADD COLUMN of_firm_too boolean NOT NULL DEFAULT false;
UPDATE audit.record_type SET of_firm_too = true WHERE code IN ('part', 'removal', 'classification');
-- migrate:down
