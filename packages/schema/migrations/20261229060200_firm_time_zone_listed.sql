-- owner: rcm_owner_tables
-- migrate:up
-- Eastern, Central, Mountain, Arizona, Pacific, Alaska and Hawaii. The two functions that
-- convert, platform.local_date and platform.local_instant, hold the same seven.
ALTER TABLE identity.firm
  ADD CONSTRAINT firm_time_zone CHECK (time_zone IN (
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
    'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu')) NOT VALID,
  ADD CONSTRAINT firm_time_zone_while_open CHECK (
    time_zone IS NOT NULL OR state = 'closed') NOT VALID;
-- migrate:down
