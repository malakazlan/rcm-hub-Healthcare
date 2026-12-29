-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE files.received_file
  ADD CONSTRAINT received_file_file_kind CHECK (
    file_kind IN ('pdf', 'png', 'jpeg', 'tiff', 'csv', 'xlsx', 'zip', 'x12')) NOT VALID,
  ADD CONSTRAINT received_file_failed_attempts CHECK (failed_attempts >= 0) NOT VALID,
  ADD CONSTRAINT received_file_reason CHECK (
    reason IN ('not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan', 'scan_partial',
               'scanner_down', 'signatures_old', 'over_plan_limit', 'reader_down', 'worker_failed',
               'card_data', 'failed_later_scan', 'confidence_low')) NOT VALID;
-- migrate:down
