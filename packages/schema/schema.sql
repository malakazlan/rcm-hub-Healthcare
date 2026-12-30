--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: audit; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA audit;


ALTER SCHEMA audit OWNER TO rcm_owner_tables;

--
-- Name: files; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA files;


ALTER SCHEMA files OWNER TO rcm_owner_tables;

--
-- Name: identity; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA identity;


ALTER SCHEMA identity OWNER TO rcm_owner_tables;

--
-- Name: notice; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA notice;


ALTER SCHEMA notice OWNER TO rcm_owner_tables;

--
-- Name: platform; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA platform;


ALTER SCHEMA platform OWNER TO rcm_owner_tables;

--
-- Name: SCHEMA platform; Type: COMMENT; Schema: -; Owner: rcm_owner_tables
--

COMMENT ON SCHEMA platform IS 'Tables of the platform itself, such as the record of applied migrations';


--
-- Name: queue; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA queue;


ALTER SCHEMA queue OWNER TO rcm_owner_tables;

--
-- Name: settings; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA settings;


ALTER SCHEMA settings OWNER TO rcm_owner_tables;

--
-- Name: short; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA short;


ALTER SCHEMA short OWNER TO rcm_owner_tables;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: page; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.page (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid NOT NULL,
    received_file_id uuid,
    file_page_number integer NOT NULL,
    part_page_number integer NOT NULL,
    page_kind text,
    width integer NOT NULL,
    height integer NOT NULL,
    turn_corrected integer DEFAULT 0 NOT NULL,
    tilt_corrected numeric(4,1) DEFAULT 0 NOT NULL,
    drawing_version text NOT NULL,
    text_source text DEFAULT 'none'::text NOT NULL,
    is_read_once boolean DEFAULT false NOT NULL,
    reading_confidence numeric(4,3),
    mask_state text DEFAULT 'none'::text NOT NULL,
    restricted_kind text,
    is_protected boolean DEFAULT false NOT NULL,
    masked_image uuid,
    image_hash bytea,
    unmasked_destroyed_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT page_drawing_version CHECK (((drawing_version ~ '^pd[0-9]+-pdfium[0-9.]+-pil[0-9.]+$'::text) AND (length(drawing_version) <= 40))),
    CONSTRAINT page_file_page_number CHECK (((file_page_number >= 1) AND (file_page_number <= 2000))),
    CONSTRAINT page_height CHECK ((height >= 1)),
    CONSTRAINT page_image CHECK (((masked_image IS NULL) = (image_hash IS NULL))),
    CONSTRAINT page_image_hash CHECK ((octet_length(image_hash) = 32)),
    CONSTRAINT page_mask_state CHECK ((mask_state = ANY (ARRAY['none'::text, 'proposed'::text, 'in_force'::text]))),
    CONSTRAINT page_page_kind CHECK ((page_kind = ANY (ARRAY['cheque'::text, 'card'::text, 'blank_or_separator'::text]))),
    CONSTRAINT page_part_page_number CHECK (((part_page_number >= 1) AND (part_page_number <= 2000))),
    CONSTRAINT page_reading_confidence CHECK (((reading_confidence >= (0)::numeric) AND (reading_confidence <= (1)::numeric))),
    CONSTRAINT page_restricted_kind CHECK ((restricted_kind = ANY (ARRAY['coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text]))),
    CONSTRAINT page_size CHECK ((((width)::bigint * height) <= 100000000)),
    CONSTRAINT page_text_source CHECK ((text_source = ANY (ARRAY['text_layer'::text, 'scan'::text, 'none'::text]))),
    CONSTRAINT page_tilt_corrected CHECK (((tilt_corrected >= ('-45'::integer)::numeric) AND (tilt_corrected <= (45)::numeric))),
    CONSTRAINT page_turn_corrected CHECK ((turn_corrected = ANY (ARRAY[0, 90, 180, 270]))),
    CONSTRAINT page_version CHECK ((version > 0)),
    CONSTRAINT page_width CHECK ((width >= 1))
);

ALTER TABLE ONLY files.page FORCE ROW LEVEL SECURITY;


ALTER TABLE files.page OWNER TO rcm_owner_tables;

--
-- Name: area_in_page(files.page, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.area_in_page(held files.page, area jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT ((area ->> 'left')::numeric + (area ->> 'width')::numeric
            <= CASE WHEN held.turn_corrected IN (90, 270) THEN held.height ELSE held.width END
          AND (area ->> 'top')::numeric + (area ->> 'height')::numeric
            <= CASE WHEN held.turn_corrected IN (90, 270) THEN held.width ELSE held.height END) IS TRUE
$$;


ALTER FUNCTION files.area_in_page(held files.page, area jsonb) OWNER TO rcm_owner_files;

--
-- Name: area_turned(jsonb, integer, integer, integer); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.area_turned(area jsonb, turn integer, width integer, height integer) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE turn
           WHEN 0 THEN area
           WHEN 90 THEN jsonb_build_object('left', height - a.top - a.high, 'top', a.start,
                                           'width', a.high, 'height', a.wide)
           WHEN 180 THEN jsonb_build_object('left', width - a.start - a.wide, 'top', height - a.top - a.high,
                                            'width', a.wide, 'height', a.high)
           WHEN 270 THEN jsonb_build_object('left', a.top, 'top', width - a.start - a.wide,
                                            'width', a.high, 'height', a.wide)
         END
    FROM (SELECT (area ->> 'left')::integer, (area ->> 'top')::integer,
                 (area ->> 'width')::integer, (area ->> 'height')::integer) AS a (start, top, wide, high)
$$;


ALTER FUNCTION files.area_turned(area jsonb, turn integer, width integer, height integer) OWNER TO rcm_owner_files;

--
-- Name: check_begin(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_begin(received_file uuid) RETURNS TABLE(outcome text, object uuid, size bigint, practice uuid, account uuid, file_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, false);
BEGIN
  IF held.state NOT IN ('received', 'waiting', 'failed', 'checking') OR held.given_up_at IS NOT NULL THEN
    outcome := 'not_now';
  ELSIF held.state = 'failed' AND held.failed_attempts >= 3 THEN
    outcome := 'needs_person';
  ELSE
    outcome := 'begun';
    object := held.object;
    size := held.size;
    practice := files.check_practice(held);
    account := held.origin_account_id;
    file_name := held.file_name;
    UPDATE files.received_file AS f
       SET state = 'checking', reason = NULL, version = f.version + 1
     WHERE f.firm_id = held.firm_id AND f.id = held.id;
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.check_begin(received_file uuid) OWNER TO rcm_owner_files;

--
-- Name: check_fail(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_fail(received_file uuid, reason text) RETURNS TABLE(outcome text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  IF check_fail.reason IS DISTINCT FROM 'worker_failed' THEN
    RAISE EXCEPTION 'a check does not fail for this reason' USING ERRCODE = 'check_violation';
  END IF;
  outcome := 'failed';
  attempts := held.failed_attempts + 1;
  UPDATE files.received_file AS f
     SET state = 'failed', failed_attempts = attempts, reason = check_fail.reason, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.check_fail(received_file uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: received_file; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.received_file (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    receipt_id uuid NOT NULL,
    upload_id uuid,
    content_hash bytea NOT NULL,
    size bigint NOT NULL,
    file_name text,
    origin text NOT NULL,
    origin_account_id uuid,
    received_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    earlier_receipt_id uuid,
    erase_when_unheld boolean DEFAULT false NOT NULL,
    object uuid NOT NULL,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    file_kind text,
    failed_attempts integer DEFAULT 0 NOT NULL,
    reason text,
    given_up_at timestamp with time zone,
    CONSTRAINT received_file_content_hash CHECK ((octet_length(content_hash) = 32)),
    CONSTRAINT received_file_failed_attempts CHECK ((failed_attempts >= 0)),
    CONSTRAINT received_file_file_kind CHECK ((file_kind = ANY (ARRAY['pdf'::text, 'png'::text, 'jpeg'::text, 'tiff'::text, 'csv'::text, 'xlsx'::text, 'zip'::text, 'x12'::text]))),
    CONSTRAINT received_file_file_name CHECK (((length(file_name) >= 1) AND (length(file_name) <= 255))),
    CONSTRAINT received_file_origin CHECK ((origin = ANY (ARRAY['upload'::text, 'clearinghouse'::text, 'client_user'::text, 'platform'::text]))),
    CONSTRAINT received_file_origin_account CHECK (((origin = ANY (ARRAY['upload'::text, 'client_user'::text])) = (origin_account_id IS NOT NULL))),
    CONSTRAINT received_file_reason CHECK ((reason = ANY (ARRAY['not_a_kind'::text, 'kind_not_yet_accepted'::text, 'over_limit'::text, 'failed_scan'::text, 'scan_partial'::text, 'scanner_down'::text, 'signatures_old'::text, 'over_plan_limit'::text, 'reader_down'::text, 'worker_failed'::text, 'card_data'::text, 'failed_later_scan'::text, 'confidence_low'::text]))),
    CONSTRAINT received_file_size CHECK (((size >= 1) AND (size <= 209715200))),
    CONSTRAINT received_file_state CHECK ((state = ANY (ARRAY['received'::text, 'waiting'::text, 'checking'::text, 'failed'::text, 'held_unread'::text, 'to_be_sorted'::text, 'sealed'::text, 'quarantined'::text, 'being_erased'::text]))),
    CONSTRAINT received_file_version CHECK ((version > 0))
);

ALTER TABLE ONLY files.received_file FORCE ROW LEVEL SECURITY;


ALTER TABLE files.received_file OWNER TO rcm_owner_tables;

--
-- Name: check_held(uuid, boolean); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_held(received_file uuid, checking boolean) RETURNS files.received_file
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  held files.received_file;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a file is checked under the scope of a step'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The key of a file never changes, so it is the one that is read before the lock.
  PERFORM FROM files.received_file_live_key AS k
    WHERE k.firm_id = firm
      AND k.id = (SELECT f.receipt_id FROM files.received_file AS f
                   WHERE f.firm_id = firm AND f.id = check_held.received_file)
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.received_file AS f
    WHERE f.firm_id = firm AND f.id = check_held.received_file
      FOR NO KEY UPDATE;
  -- One of another firm and one that is not there have one answer.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the file is not one of the firm' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (platform.scope_all() OR files.check_practice(held) = ANY (platform.scope_practices())) IS NOT TRUE THEN
    RAISE EXCEPTION 'the file is not one of the practices of the scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF checking AND held.state <> 'checking' THEN
    RAISE EXCEPTION 'the file is not being checked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN held;
END
$$;


ALTER FUNCTION files.check_held(received_file uuid, checking boolean) OWNER TO rcm_owner_files;

--
-- Name: check_object(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_object(received_file uuid) RETURNS TABLE(object_token uuid, key_reference uuid, content_hash bytea, state text, keyed_hash bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  RETURN QUERY
  SELECT s.object_token, s.key_reference, s.content_hash, s.state, k.content_hash
    FROM files.stored_object AS s
    JOIN files.received_file_live_key AS k ON k.firm_id = s.firm_id AND k.id = held.receipt_id
   WHERE s.firm_id = held.firm_id AND s.id = held.object;
END
$$;


ALTER FUNCTION files.check_object(received_file uuid) OWNER TO rcm_owner_files;

--
-- Name: check_practice(files.received_file); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_practice(held files.received_file) RETURNS uuid
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  practice uuid;
BEGIN
  SELECT u.practice_id INTO practice FROM files.upload AS u
    WHERE u.firm_id = held.firm_id AND u.received_file_id = held.id;
  IF practice IS NULL THEN
    RAISE EXCEPTION 'the practice of the file is not known' USING ERRCODE = 'check_violation';
  END IF;
  RETURN practice;
END
$$;


ALTER FUNCTION files.check_practice(held files.received_file) OWNER TO rcm_owner_files;

--
-- Name: check_refuse(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_refuse(received_file uuid, reason text) RETURNS TABLE(outcome text, object uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  keyed_hash bytea;
BEGIN
  IF (check_refuse.reason IN ('not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan',
                              'scan_partial')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a file is not refused for this reason' USING ERRCODE = 'check_violation';
  END IF;
  -- A later receipt of the same bytes names this one as the earlier, which is gone now.
  UPDATE files.received_file AS f
     SET earlier_receipt_id = NULL, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.earlier_receipt_id = held.receipt_id;
  DELETE FROM files.received_file AS f WHERE f.firm_id = held.firm_id AND f.id = held.id;
  DELETE FROM files.received_file_live_key AS k WHERE k.firm_id = held.firm_id AND k.id = held.receipt_id
    RETURNING k.content_hash INTO keyed_hash;
  INSERT INTO files.refused_file_record (firm_id, content_hash, size, reason, account_id)
  VALUES (held.firm_id, keyed_hash, held.size, check_refuse.reason, held.origin_account_id);
  outcome := 'refused';
  object := held.object;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.check_refuse(received_file uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: check_seal(uuid, text, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb) RETURNS TABLE(outcome text, made integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  practice constant uuid := files.check_practice(held);
BEGIN
  IF kind IS NULL OR jsonb_typeof(parts) IS DISTINCT FROM 'array' OR parts = '[]' THEN
    RAISE EXCEPTION 'a file is sealed with its kind and one part at the least'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The object of a part is of that part alone. With the bytes of the file, or of another part,
  -- it would lose them when that one is erased.
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (id uuid, object uuid)
              WHERE NOT EXISTS (SELECT FROM files.stored_object AS s
                                 WHERE s.firm_id = held.firm_id AND s.id = p.object AND s.practice_id = practice
                                   AND s.owner_type = 'part' AND s.owner_id = p.id)) THEN
    RAISE EXCEPTION 'a part has no object of its own' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (kind text) WHERE p.kind IS NULL) THEN
    RAISE EXCEPTION 'a part does not tell its kind' USING ERRCODE = 'check_violation';
  END IF;
  -- One without pages says so, and has no version of a drawing.
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (pages jsonb, drawing_version text)
              WHERE jsonb_typeof(p.pages) IS DISTINCT FROM 'array'
                 OR (p.pages = '[]') IS DISTINCT FROM (p.drawing_version IS NULL)) THEN
    RAISE EXCEPTION 'a part does not tell its pages and how they are drawn' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(parts) AS p (pages jsonb),
                         jsonb_array_elements(p.pages) WITH ORDINALITY AS g (page, place)
              WHERE g.page -> 'number' IS DISTINCT FROM to_jsonb(g.place)) THEN
    RAISE EXCEPTION 'the pages of a part do not run from 1' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin,
                          origin_account_id, received_at, received_file_hash, content_hash, byte_ranges,
                          page_count, file_kind, file_name, retention_start, reason, object, state)
  SELECT p.id, held.firm_id, practice, held.receipt_id, held.id, p.number, held.origin,
         held.origin_account_id, held.received_at, p.received_file_hash, p.content_hash, p.byte_ranges,
         nullif(jsonb_array_length(p.pages), 0), p.kind, p.file_name,
         -- The day of the receipt in UTC: a day by the zone of the session would be anybody's.
         (held.received_at AT TIME ZONE 'UTC')::date, 'reader_down', p.object, 'waiting'
    FROM jsonb_to_recordset(parts) AS p (
           id uuid, number integer, object uuid, content_hash bytea, received_file_hash bytea,
           byte_ranges jsonb, pages jsonb, kind text, file_name text);
  GET DIAGNOSTICS made = ROW_COUNT;
  INSERT INTO files.page (firm_id, practice_id, part_id, received_file_id, file_page_number, part_page_number,
                          width, height, drawing_version, restricted_kind, is_protected)
  SELECT p.firm_id, p.practice_id, p.id, p.received_file_id, g.number, g.number,
         g.width, g.height, told.drawing_version, p.restricted_kind, p.is_protected
    FROM jsonb_to_recordset(parts) AS told (id uuid, pages jsonb, drawing_version text)
    JOIN files.part AS p ON p.firm_id = held.firm_id AND p.id = told.id
   CROSS JOIN jsonb_to_recordset(told.pages) AS g (number integer, width integer, height integer);
  UPDATE files.received_file AS f
     SET state = 'sealed', file_kind = kind, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  outcome := 'sealed';
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb) OWNER TO rcm_owner_files;

--
-- Name: check_wait(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.check_wait(received_file uuid, reason text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
BEGIN
  IF (check_wait.reason IN ('scanner_down', 'signatures_old')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a file does not wait for this reason' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE files.received_file AS f
     SET state = 'waiting', reason = check_wait.reason, version = f.version + 1
   WHERE f.firm_id = held.firm_id AND f.id = held.id;
  RETURN 'waiting';
END
$$;


ALTER FUNCTION files.check_wait(received_file uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: end_live_key(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.end_live_key(receipt uuid) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  UPDATE files.received_file_live_key AS k SET is_live = false
   WHERE k.firm_id = platform.scope_firm() AND k.id = end_live_key.receipt AND k.is_live
$$;


ALTER FUNCTION files.end_live_key(receipt uuid) OWNER TO rcm_owner_files;

--
-- Name: erasure_due(); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.erasure_due() RETURNS TABLE(document_kind text, due_count bigint, held_count bigint, oldest_due date, confirmed boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH period AS MATERIALIZED (
    SELECT k.kind, files.retention_years(platform.scope_firm(), k.kind) AS years, r.change_request_id IS NOT NULL AS confirmed,
           (statement_timestamp() AT TIME ZONE 'UTC')::date AS today
      FROM unnest('{payment_file,claim_file,spreadsheet,clinical_note,denial_letter,insurer_decision,authorization_letter,signed_statement,patient_consent,insurer_reference_document,practice_agreement,records_request,refund_demand,platform_document,coverage_answer,insurer_contract,fee_schedule,schedule_confirmation,payment_statement,patient_payment,other}'::text[])
           WITH ORDINALITY AS k (kind, place)
      LEFT JOIN files.retention_rule AS r
        ON r.firm_id = platform.scope_firm() AND r.document_kind = k.kind AND r.state = 'in_force'
     WHERE platform.scope_is_of_staff()
       AND (platform.scope_reaches('file.retention.manage', NULL) OR platform.scope_reaches('file.hold.manage', NULL))
     ORDER BY k.place
  ), ended AS (
    SELECT d.kind, d.ends,
           EXISTS (SELECT FROM files.legal_hold AS h
                    WHERE h.firm_id = p.firm_id AND h.state = 'active'
                      AND (h.scope_kind = 'firm' OR h.practice_id = p.practice_id OR h.part_id = p.id)) AS held
      FROM files.part AS p
      JOIN period AS e ON e.kind = coalesce(p.document_kind, 'other')
     CROSS JOIN LATERAL (SELECT e.kind, (p.retention_start + make_interval(years => e.years))::date AS ends) AS d
     WHERE p.firm_id = platform.scope_firm()
       AND p.state IN ('ready', 'needs_attention', 'failed', 'quarantined')
       -- So many years have so many days at least, which the index can look for.
       AND p.retention_start <= e.today - 365 * (SELECT min(shortest.years) FROM period AS shortest)
       AND d.ends <= e.today
  )
  SELECT e.kind, count(d.kind) FILTER (WHERE NOT d.held), count(d.kind) FILTER (WHERE d.held),
         min(d.ends) FILTER (WHERE NOT d.held), e.confirmed
    FROM period AS e LEFT JOIN ended AS d ON d.kind = e.kind
   GROUP BY e.kind, e.confirmed
   ORDER BY e.kind
$$;


ALTER FUNCTION files.erasure_due() OWNER TO rcm_owner_files;

--
-- Name: file_give_up(uuid, uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.file_give_up(practice uuid, received_file uuid, reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := files.removal_firm();
  held files.received_file;
  made uuid;
BEGIN
  -- The receipt of a file never changes, so it is the one that is read before the lock.
  held := files.receipt_held((SELECT f.receipt_id FROM files.received_file AS f
                               WHERE f.firm_id = firm AND f.id = file_give_up.received_file));
  -- The practice is asked as of a document that failed: the gate without its kind.
  IF held.id IS NULL OR files.check_practice(held) IS DISTINCT FROM practice
     OR files.part_in_scope('failed', true, NULL, practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(practice);
  IF held.state <> 'failed' OR held.given_up_at IS NOT NULL THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  INSERT INTO files.removal AS r (firm_id, practice_id, received_file_id, reason_code, state_before, removed_by, state)
  VALUES (firm, practice, held.id, file_give_up.reason, 'failed', platform.scope_account(), 'hidden')
  RETURNING r.id INTO made;
  UPDATE files.received_file AS f SET given_up_at = clock_timestamp(), version = f.version + 1
   WHERE f.firm_id = firm AND f.id = held.id;
  PERFORM files.end_live_key(held.receipt_id);
  RETURN made;
END
$$;


ALTER FUNCTION files.file_give_up(practice uuid, received_file uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: flag_resolve(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.flag_resolve(flag uuid, decision text) RETURNS TABLE(outcome text, practice uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  seen files.part;
  held files.text_flag;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a flag is resolved only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO seen FROM files.part AS p
    WHERE p.firm_id = firm
      AND p.id = (SELECT f.part_id FROM files.text_flag AS f WHERE f.firm_id = firm AND f.id = flag_resolve.flag);
  IF files.part_visible(seen.state, seen.file_state_ok, seen.restricted_kind, seen.document_kind,
                        seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a flag is resolved only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = firm
      AND g.id = (SELECT f.page_id FROM files.text_flag AS f WHERE f.firm_id = firm AND f.id = flag_resolve.flag)
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.text_flag AS f
    WHERE f.firm_id = firm AND f.id = flag_resolve.flag
      FOR NO KEY UPDATE;
  IF held.state <> 'open' THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  IF (held.flag_kind = 'hidden_or_differing_text' AND decision = 'confirmed_against_image') IS NOT TRUE THEN
    RAISE EXCEPTION 'flag_decision' USING ERRCODE = 'check_violation', CONSTRAINT = 'flag_decision';
  END IF;
  UPDATE files.text_flag AS f
     SET decision = flag_resolve.decision, resolved_by = platform.scope_account(), resolved_at = clock_timestamp(),
         state = 'resolved', version = f.version + 1
   WHERE f.firm_id = firm AND f.id = held.id;
  outcome := 'resolved';
  practice := seen.practice_id;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.flag_resolve(flag uuid, decision text) OWNER TO rcm_owner_files;

--
-- Name: flags_of(uuid, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.flags_of(practice uuid, part uuid) RETURNS TABLE(id uuid, page uuid, region jsonb, flag_kind text, raised_by text, state text, decision text, resolved_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  seen files.part;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'the flags of a document are told only to a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO seen FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = flags_of.part 
      AND p.practice_id IS NOT DISTINCT FROM flags_of.practice;
  IF files.part_visible(seen.state, seen.file_state_ok, seen.restricted_kind, seen.document_kind,
                        seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.view', seen.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'the flags of a document are told only to a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  SELECT f.id, f.page_id, f.region, f.flag_kind, f.raised_by, f.state, f.decision, f.resolved_at
    FROM files.text_flag AS f
    LEFT JOIN files.text_version_state AS s ON s.firm_id = f.firm_id AND s.text_version_id = f.text_version_id
   WHERE f.firm_id = seen.firm_id AND f.part_id = seen.id
     AND (f.text_version_id IS NULL OR s.state = 'current')
   ORDER BY f.id;
END
$$;


ALTER FUNCTION files.flags_of(practice uuid, part uuid) OWNER TO rcm_owner_files;

--
-- Name: hold_guard(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.hold_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
         AND (NEW.firm_id, NEW.scope_kind, NEW.practice_id, NEW.part_id, NEW.copied_from_id, NEW.set_by, NEW.set_at)
               IS DISTINCT FROM (OLD.firm_id, OLD.scope_kind, OLD.practice_id, OLD.part_id, OLD.copied_from_id,
                                 OLD.set_by, OLD.set_at)) THEN
    RAISE EXCEPTION 'hold_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'hold_kept';
  END IF;
  IF NEW.state = 'cleared' AND NEW.change_request_id IS NULL
     AND NOT EXISTS (SELECT FROM files.legal_hold AS h
                      WHERE h.firm_id = NEW.firm_id AND h.id = NEW.copied_from_id AND h.state = 'cleared') THEN
    RAISE EXCEPTION 'hold_two_people' USING ERRCODE = 'check_violation', CONSTRAINT = 'hold_two_people';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION files.hold_guard() OWNER TO rcm_owner_tables;

--
-- Name: hold_lock(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.hold_lock(practice uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  place constant bytea := uuid_send(coalesce(practice, platform.scope_firm()));
BEGIN
  PERFORM pg_advisory_xact_lock(substr(place, 9, 4)::integer, substr(place, 13, 4)::integer);
END
$$;


ALTER FUNCTION files.hold_lock(practice uuid) OWNER TO rcm_owner_files;

--
-- Name: hold_set(text, uuid, uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.hold_set(scope_kind text, practice uuid, part uuid, reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  made uuid;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a hold is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF platform.scope_reaches('file.hold.manage', practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.hold_lock(practice);
  -- After the lock, in a statement of its own, which sees what was committed meanwhile.
  IF hold_set.scope_kind = 'document'
     AND NOT EXISTS (SELECT FROM files.part_open(hold_set.part) AS p
                      WHERE p.practice_id IS NOT DISTINCT FROM hold_set.practice) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  INSERT INTO files.legal_hold (firm_id, scope_kind, practice_id, part_id, reason, set_by, state)
  VALUES (platform.scope_firm(), hold_set.scope_kind,
          CASE WHEN hold_set.scope_kind IS DISTINCT FROM 'document' THEN practice END,
          part, hold_set.reason, platform.scope_account(), 'active')
  RETURNING id INTO made;
  RETURN made;
END
$$;


ALTER FUNCTION files.hold_set(scope_kind text, practice uuid, part uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: holds_copy(uuid, uuid[]); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.holds_copy(from_part uuid, to_parts uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  source files.part;
BEGIN
  SELECT p.* INTO source FROM files.part AS p WHERE p.firm_id = firm AND p.id = from_part;
  IF source.id IS NULL
     OR EXISTS (SELECT FROM unnest(to_parts) AS t (id)
                 WHERE NOT EXISTS (SELECT FROM files.part AS p WHERE p.firm_id = firm AND p.id = t.id)) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.hold_lock(source.practice_id);
  INSERT INTO files.legal_hold (firm_id, scope_kind, part_id, copied_from_id, reason, set_by, set_at, state)
  SELECT h.firm_id, 'document', t.id, coalesce(h.copied_from_id, h.id), h.reason, h.set_by, h.set_at, 'active'
    FROM files.legal_hold AS h CROSS JOIN unnest(to_parts) AS t (id)
   WHERE h.firm_id = firm AND h.part_id = from_part AND h.state = 'active';
END
$$;


ALTER FUNCTION files.holds_copy(from_part uuid, to_parts uuid[]) OWNER TO rcm_owner_files;

--
-- Name: holds_of(uuid, uuid, integer); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.holds_of(practice uuid, after uuid, "limit" integer) RETURNS TABLE(id uuid, scope_kind text, practice_id uuid, part_id uuid, copied_from_id uuid, reason text, set_by uuid, set_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
BEGIN
  IF (holds_of."limit" BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 200 holds' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT h.id, h.scope_kind, coalesce(h.practice_id, p.practice_id), h.part_id, h.copied_from_id, h.reason,
         h.set_by, h.set_at
    FROM files.legal_hold AS h
    LEFT JOIN files.part AS p ON p.firm_id = h.firm_id AND p.id = h.part_id
   WHERE h.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND h.state = 'active' AND (h.part_id IS NULL OR p.id IS NOT NULL)
     AND platform.scope_reaches('file.hold.manage', CASE h.scope_kind
           WHEN 'firm' THEN holds_of.practice ELSE coalesce(h.practice_id, p.practice_id) END)
     AND (holds_of.practice IS NULL OR h.scope_kind = 'firm'
          OR coalesce(h.practice_id, p.practice_id) = holds_of.practice)
     AND (holds_of.after IS NULL OR h.id < holds_of.after)
   ORDER BY h.id DESC
   LIMIT holds_of."limit";
END
$$;


ALTER FUNCTION files.holds_of(practice uuid, after uuid, "limit" integer) OWNER TO rcm_owner_files;

--
-- Name: kind_decide(uuid, text, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.kind_decide(part uuid, kind text, decision text) RETURNS TABLE(outcome text, restricted boolean, was text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held files.part;
  fits boolean;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a kind is decided by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  held := files.kind_held(part);
  IF files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  -- For the practice of the document, which is known only here; of one that is hidden nothing
  -- is said before.
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a kind is decided by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  fits := CASE decision
            WHEN 'confirmed' THEN
              EXISTS (SELECT FROM files.classification_and_link AS c
                       WHERE c.firm_id = held.firm_id AND c.part_id = held.id AND c.subject = 'kind'
                         AND c.state = 'proposed' AND c.document_kind = kind_decide.kind)
            WHEN 'corrected' THEN kind_decide.kind IS DISTINCT FROM held.document_kind END;
  IF fits IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  outcome := decision;
  was := held.document_kind;
  restricted := files.kind_move(held, kind);
  INSERT INTO files.classification_and_link AS c
         (firm_id, practice_id, part_id, subject, document_kind, decided_by, decided_at, state)
  VALUES (held.firm_id, held.practice_id, held.id, 'kind', kind_decide.kind, platform.scope_account(),
          clock_timestamp(), decision)
  ON CONFLICT (firm_id, part_id, subject) WHERE subject IN ('kind', 'patient', 'insurer') DO UPDATE
     SET document_kind = excluded.document_kind, none_found = false,
         -- How sure code was says nothing of the kind that a person put in its place.
         confidence = CASE excluded.state WHEN 'confirmed' THEN c.confidence END,
         decided_by = excluded.decided_by, decided_at = excluded.decided_at, state = excluded.state,
         version = c.version + 1;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.kind_decide(part uuid, kind text, decision text) OWNER TO rcm_owner_files;

--
-- Name: kind_guard(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.kind_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  -- By the mark that the gate reads, or by the kind where that says more.
  was constant text := coalesce(files.restricted_permission(OLD.restricted_kind),
                                files.restricted_permission(OLD.document_kind));
BEGIN
  IF was IS NOT NULL
     AND (was IS DISTINCT FROM files.restricted_permission(NEW.document_kind)
          OR was IS DISTINCT FROM files.restricted_permission(NEW.restricted_kind))
     AND coalesce(current_setting('rcm.files_change_request', true), '')
           !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'kind_two_people' USING ERRCODE = 'check_violation', CONSTRAINT = 'kind_two_people';
  END IF;
  RETURN NEW;
END
$_$;


ALTER FUNCTION files.kind_guard() OWNER TO rcm_owner_tables;

--
-- Name: part; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.part (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    token uuid DEFAULT uuidv7() NOT NULL,
    practice_id uuid,
    practice_count integer DEFAULT 0 NOT NULL,
    practices_resolved boolean DEFAULT true NOT NULL,
    receipt_id uuid NOT NULL,
    received_file_id uuid,
    number integer NOT NULL,
    split_from_id uuid,
    origin text NOT NULL,
    origin_account_id uuid,
    origin_connection_id uuid,
    received_at timestamp with time zone NOT NULL,
    received_file_hash bytea NOT NULL,
    content_hash bytea NOT NULL,
    byte_ranges jsonb,
    page_range jsonb,
    is_share_of_transfer boolean DEFAULT false NOT NULL,
    transfer_trace_number text,
    page_count integer,
    file_name text,
    document_kind text,
    restricted_kind text,
    is_protected boolean DEFAULT false NOT NULL,
    file_state_ok boolean DEFAULT true NOT NULL,
    retention_start date,
    failed_attempts integer DEFAULT 0 NOT NULL,
    reason text,
    object uuid,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    file_kind text,
    CONSTRAINT part_byte_ranges CHECK (((byte_ranges IS NULL) OR (
CASE
    WHEN (jsonb_typeof(byte_ranges) = 'object'::text) THEN (((byte_ranges - '{method,ranges}'::text[]) = '{}'::jsonb) AND ((byte_ranges ->> 'method'::text) = ANY (ARRAY['stored'::text, 'deflate'::text])) AND
    CASE
        WHEN (jsonb_typeof((byte_ranges -> 'ranges'::text)) = 'array'::text) THEN (jsonb_array_length((byte_ranges -> 'ranges'::text)) > 0)
        ELSE NULL::boolean
    END)
    ELSE NULL::boolean
END IS TRUE))),
    CONSTRAINT part_content_hash CHECK ((octet_length(content_hash) = 32)),
    CONSTRAINT part_document_kind CHECK ((document_kind = ANY (ARRAY['payment_file'::text, 'claim_file'::text, 'spreadsheet'::text, 'clinical_note'::text, 'denial_letter'::text, 'insurer_decision'::text, 'authorization_letter'::text, 'signed_statement'::text, 'patient_consent'::text, 'insurer_reference_document'::text, 'practice_agreement'::text, 'records_request'::text, 'refund_demand'::text, 'platform_document'::text, 'coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text, 'payment_statement'::text, 'patient_payment'::text, 'other'::text]))),
    CONSTRAINT part_failed_attempts CHECK ((failed_attempts >= 0)),
    CONSTRAINT part_file_kind CHECK ((file_kind = ANY (ARRAY['pdf'::text, 'png'::text, 'jpeg'::text, 'tiff'::text, 'csv'::text, 'xlsx'::text, 'zip'::text, 'x12'::text]))),
    CONSTRAINT part_file_name CHECK (((length(file_name) >= 1) AND (length(file_name) <= 255))),
    CONSTRAINT part_number CHECK ((number >= 1)),
    CONSTRAINT part_origin CHECK ((origin = ANY (ARRAY['upload'::text, 'clearinghouse'::text, 'client_user'::text, 'platform'::text]))),
    CONSTRAINT part_page_count CHECK (((page_count >= 1) AND (page_count <= 2000))),
    CONSTRAINT part_page_range CHECK (((page_range IS NULL) OR (
CASE
    WHEN (jsonb_typeof(page_range) = 'array'::text) THEN (jsonb_array_length(page_range) > 0)
    ELSE NULL::boolean
END IS TRUE))),
    CONSTRAINT part_place CHECK ((num_nonnulls(byte_ranges, page_range) = 1)),
    CONSTRAINT part_practice CHECK (((practice_id IS NOT NULL) OR (state = 'held'::text) OR ((document_kind = 'insurer_reference_document'::text) IS TRUE) OR (practice_count > 0))),
    CONSTRAINT part_practice_count CHECK ((practice_count >= 0)),
    CONSTRAINT part_reason CHECK ((reason = ANY (ARRAY['not_a_kind'::text, 'kind_not_yet_accepted'::text, 'over_limit'::text, 'failed_scan'::text, 'scan_partial'::text, 'scanner_down'::text, 'signatures_old'::text, 'over_plan_limit'::text, 'reader_down'::text, 'worker_failed'::text, 'card_data'::text, 'failed_later_scan'::text, 'confidence_low'::text]))),
    CONSTRAINT part_received_file_hash CHECK ((octet_length(received_file_hash) = 33)),
    CONSTRAINT part_restricted_kind CHECK ((restricted_kind = ANY (ARRAY['coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text]))),
    CONSTRAINT part_state CHECK ((state = ANY (ARRAY['held'::text, 'waiting'::text, 'reading'::text, 'ready'::text, 'needs_attention'::text, 'failed'::text, 'removed'::text, 'quarantined'::text, 'replaced_by_split'::text, 'being_erased'::text]))),
    CONSTRAINT part_transfer_trace_number CHECK ((is_share_of_transfer = (transfer_trace_number IS NOT NULL))),
    CONSTRAINT part_version CHECK ((version > 0))
);

ALTER TABLE ONLY files.part FORCE ROW LEVEL SECURITY;


ALTER TABLE files.part OWNER TO rcm_owner_tables;

--
-- Name: kind_held(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.kind_held(part uuid) RETURNS files.part
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held files.part;
BEGIN
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = kind_held.part
      FOR NO KEY UPDATE;
  RETURN held;
END
$$;


ALTER FUNCTION files.kind_held(part uuid) OWNER TO rcm_owner_files;

--
-- Name: kind_move(files.part, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.kind_move(held files.part, kind text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  was constant text := files.restricted_permission(held.document_kind);
  opens constant text := files.restricted_permission(kind);
BEGIN
  IF was IS NOT NULL AND was IS DISTINCT FROM opens THEN
    RAISE EXCEPTION 'two_people_needed' USING ERRCODE = 'check_violation', CONSTRAINT = 'two_people_needed';
  END IF;
  -- A document of a practice is no reference document, and one of the firm is nothing else.
  IF (kind = 'insurer_reference_document') IS DISTINCT FROM (held.practice_id IS NULL) THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  UPDATE files.part AS p
     SET document_kind = kind_move.kind,
         restricted_kind = CASE WHEN opens IS NOT NULL THEN kind_move.kind END,
         version = p.version + 1
   WHERE p.firm_id = held.firm_id AND p.id = held.id;
  -- 39: delete search_entry rows of the part here
  RETURN opens IS NOT NULL;
END
$$;


ALTER FUNCTION files.kind_move(held files.part, kind text) OWNER TO rcm_owner_files;

--
-- Name: kind_propose(uuid, text, numeric); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.kind_propose(part uuid, kind text, confidence numeric) RETURNS TABLE(outcome text, restricted boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held files.part;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'a kind is proposed under the scope of a step' USING ERRCODE = 'insufficient_privilege';
  END IF;
  held := files.kind_held(part);
  IF files.part_in_scope(held.state, held.file_state_ok, held.document_kind, held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF EXISTS (SELECT FROM files.classification_and_link AS c
              WHERE c.firm_id = held.firm_id AND c.part_id = held.id AND c.subject = 'kind'
                AND c.state <> 'proposed') THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  outcome := 'proposed';
  restricted := files.kind_move(held, kind);
  INSERT INTO files.classification_and_link AS c
         (firm_id, practice_id, part_id, subject, document_kind, confidence, state)
  VALUES (held.firm_id, held.practice_id, held.id, 'kind', kind_propose.kind, kind_propose.confidence, 'proposed')
  ON CONFLICT (firm_id, part_id, subject) WHERE subject IN ('kind', 'patient', 'insurer') DO UPDATE
     SET document_kind = excluded.document_kind, none_found = false, confidence = excluded.confidence,
         version = c.version + 1;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.kind_propose(part uuid, kind text, confidence numeric) OWNER TO rcm_owner_files;

--
-- Name: mask_allowed(uuid, files.part); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_allowed(practice uuid, held files.part) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a mask is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.practice_id IS DISTINCT FROM practice OR files.mask_part_visible(held) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a mask is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;


ALTER FUNCTION files.mask_allowed(practice uuid, held files.part) OWNER TO rcm_owner_files;

--
-- Name: mask_confirm(uuid, uuid, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_confirm(practice uuid, page uuid, proposal uuid) RETURNS TABLE(mask uuid, reason text, whole_page boolean, mask_state text, object_practice uuid, object_token uuid, key_reference uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  proposed constant files.page_mask := files.mask_of(held, proposal, 'proposed');
  in_place constant uuid := files.mask_in_place(proposed, proposed.whole_page, proposed.area);
BEGIN
  IF in_place IS NOT NULL THEN
    RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_drop(proposed, in_place));
    RETURN;
  END IF;
  UPDATE files.page_mask AS m
     SET state = 'in_force', confirmed_by = platform.scope_account(),
         confirmed_under = 'file.classify.confirm', confirmed_at = clock_timestamp()
   WHERE m.firm_id = held.firm_id AND m.id = proposed.id;
  RETURN QUERY SELECT * FROM files.mask_settle(held, proposed.id);
END
$$;


ALTER FUNCTION files.mask_confirm(practice uuid, page uuid, proposal uuid) OWNER TO rcm_owner_files;

--
-- Name: mask_correct(uuid, uuid, uuid, boolean, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb) RETURNS TABLE(mask uuid, reason text, whole_page boolean, mask_state text, object_practice uuid, object_token uuid, key_reference uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  proposed constant files.page_mask := files.mask_of(held, proposal, 'proposed');
  in_place constant uuid := files.mask_in_place(proposed, whole, area);
BEGIN
  IF in_place IS NOT NULL THEN
    RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_drop(proposed, in_place));
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, proposed.reason, whole, area, proposed.id));
END
$$;


ALTER FUNCTION files.mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb) OWNER TO rcm_owner_files;

--
-- Name: mask_covers(boolean, jsonb, boolean, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_covers(whole boolean, area jsonb, other_whole boolean, other jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT (whole
          OR (NOT other_whole
              AND (area ->> 'left')::numeric <= (other ->> 'left')::numeric
              AND (area ->> 'top')::numeric <= (other ->> 'top')::numeric
              AND (area ->> 'left')::numeric + (area ->> 'width')::numeric
                    >= (other ->> 'left')::numeric + (other ->> 'width')::numeric
              AND (area ->> 'top')::numeric + (area ->> 'height')::numeric
                    >= (other ->> 'top')::numeric + (other ->> 'height')::numeric)) IS TRUE
$$;


ALTER FUNCTION files.mask_covers(whole boolean, area jsonb, other_whole boolean, other jsonb) OWNER TO rcm_owner_files;

--
-- Name: page_mask; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.page_mask (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    page_id uuid NOT NULL,
    whole_page boolean NOT NULL,
    area jsonb,
    reason text NOT NULL,
    proposed_by_code boolean NOT NULL,
    marked_by uuid,
    confirmed_by uuid,
    confirmed_under text,
    confirmed_at timestamp with time zone,
    replaces_id uuid,
    change_request_id uuid,
    state text CONSTRAINT page_mask_state_not_null1 NOT NULL,
    CONSTRAINT page_mask_area CHECK (((area IS NULL) OR (
CASE
    WHEN (jsonb_typeof(area) = 'object'::text) THEN
    CASE
        WHEN (((area - '{left,top,width,height}'::text[]) = '{}'::jsonb) AND (jsonb_typeof((area -> 'left'::text)) = 'number'::text) AND (jsonb_typeof((area -> 'top'::text)) = 'number'::text) AND (jsonb_typeof((area -> 'width'::text)) = 'number'::text) AND (jsonb_typeof((area -> 'height'::text)) = 'number'::text)) THEN ((((area ->> 'left'::text))::numeric >= (0)::numeric) AND ((((area ->> 'left'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((area ->> 'top'::text))::numeric >= (0)::numeric) AND ((((area ->> 'top'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((area ->> 'width'::text))::numeric >= (1)::numeric) AND ((((area ->> 'width'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((area ->> 'height'::text))::numeric >= (1)::numeric) AND ((((area ->> 'height'::text))::numeric % (1)::numeric) = (0)::numeric))
        ELSE NULL::boolean
    END
    ELSE NULL::boolean
END IS TRUE))),
    CONSTRAINT page_mask_confirmed CHECK ((((confirmed_by IS NULL) = (confirmed_at IS NULL)) AND ((confirmed_under IS NULL) OR (confirmed_by IS NOT NULL)))),
    CONSTRAINT page_mask_confirmed_under CHECK ((confirmed_under = ANY (ARRAY['file.classify.confirm'::text, 'statement.sort'::text]))),
    CONSTRAINT page_mask_in_force CHECK (((state <> 'in_force'::text) OR (confirmed_by IS NOT NULL) OR (NOT proposed_by_code) OR whole_page)),
    CONSTRAINT page_mask_proposed CHECK ((proposed_by_code OR (marked_by IS NOT NULL))),
    CONSTRAINT page_mask_reason CHECK ((reason = ANY (ARRAY['cheque'::text, 'card'::text]))),
    CONSTRAINT page_mask_state CHECK ((state = ANY (ARRAY['proposed'::text, 'in_force'::text, 'replaced'::text, 'removed'::text]))),
    CONSTRAINT page_mask_whole_or_area CHECK ((whole_page = (area IS NULL)))
);

ALTER TABLE ONLY files.page_mask FORCE ROW LEVEL SECURITY;


ALTER TABLE files.page_mask OWNER TO rcm_owner_tables;

--
-- Name: mask_drop(files.page_mask, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_drop(proposed files.page_mask, in_place uuid) RETURNS uuid
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  UPDATE files.page_mask AS m SET state = 'removed' WHERE m.firm_id = proposed.firm_id AND m.id = proposed.id
  RETURNING in_place
$$;


ALTER FUNCTION files.mask_drop(proposed files.page_mask, in_place uuid) OWNER TO rcm_owner_files;

--
-- Name: mask_enlarge(uuid, uuid, uuid, boolean, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb) RETURNS TABLE(mask uuid, reason text, whole_page boolean, mask_state text, object_practice uuid, object_token uuid, key_reference uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
  in_force constant files.page_mask := files.mask_of(held, smaller, 'in_force');
BEGIN
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, in_force.reason, whole, area, in_force.id));
END
$$;


ALTER FUNCTION files.mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb) OWNER TO rcm_owner_files;

--
-- Name: mask_in_place(files.page_mask, boolean, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_in_place(proposed files.page_mask, whole boolean, area jsonb) RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT m.id FROM files.page_mask AS m
   WHERE m.firm_id = proposed.firm_id AND m.page_id = proposed.page_id AND m.state = 'in_force'
     AND files.mask_covers(m.whole_page, m.area, mask_in_place.whole, mask_in_place.area)
     AND EXISTS (SELECT FROM files.page_mask AS o
                  WHERE o.firm_id = proposed.firm_id AND o.page_id = proposed.page_id AND o.state = 'in_force'
                    AND files.mask_covers(o.whole_page, o.area, proposed.whole_page, proposed.area))
   ORDER BY m.id LIMIT 1
$$;


ALTER FUNCTION files.mask_in_place(proposed files.page_mask, whole boolean, area jsonb) OWNER TO rcm_owner_files;

--
-- Name: mask_mark(uuid, uuid, text, boolean, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb) RETURNS TABLE(mask uuid, reason text, whole_page boolean, mask_state text, object_practice uuid, object_token uuid, key_reference uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.page := files.mask_page(practice, page);
BEGIN
  RETURN QUERY SELECT * FROM files.mask_settle(held, files.mask_put(held, why, whole, area, NULL));
END
$$;


ALTER FUNCTION files.mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb) OWNER TO rcm_owner_files;

--
-- Name: mask_of(files.page, uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_of(held files.page, mask uuid, state text) RETURNS files.page_mask
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  found files.page_mask;
BEGIN
  SELECT m.* INTO found FROM files.page_mask AS m
    WHERE m.firm_id = held.firm_id AND m.page_id = held.id AND m.id = mask_of.mask;
  IF found.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF found.state <> mask_of.state THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  RETURN found;
END
$$;


ALTER FUNCTION files.mask_of(held files.page, mask uuid, state text) OWNER TO rcm_owner_files;

--
-- Name: mask_page(uuid, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_page(practice uuid, page uuid) RETURNS files.page
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  part constant files.part := files.kind_held((
    SELECT g.part_id FROM files.page AS g WHERE g.firm_id = platform.scope_firm() AND g.id = mask_page.page));
  held files.page;
BEGIN
  PERFORM files.mask_allowed(practice, part);
  SELECT g.* INTO held FROM files.page AS g
    WHERE g.firm_id = part.firm_id AND g.part_id = part.id AND g.id = mask_page.page
      FOR NO KEY UPDATE;
  -- It was moved to another document in between.
  IF held.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  RETURN held;
END
$$;


ALTER FUNCTION files.mask_page(practice uuid, page uuid) OWNER TO rcm_owner_files;

--
-- Name: mask_part_visible(files.part); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_part_visible(held files.part) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT files.part_visible(
           CASE WHEN held.state = 'held' AND held.reason = 'card_data'
                     AND platform.scope_reaches('file.classify.confirm', held.practice_id)
                THEN 'waiting' ELSE held.state END,
           held.file_state_ok, held.restricted_kind, held.document_kind, held.practice_id)
$$;


ALTER FUNCTION files.mask_part_visible(held files.part) OWNER TO rcm_owner_files;

--
-- Name: mask_put(files.page, text, boolean, jsonb, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_put(held files.page, reason text, whole_page boolean, area jsonb, replaces uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  made uuid;
BEGIN
  IF area IS NOT NULL AND NOT files.area_in_page(held, area) THEN
    RAISE EXCEPTION 'page_mask_area_outside'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_area_outside';
  END IF;
  INSERT INTO files.page_mask AS m
         (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, marked_by,
          confirmed_by, confirmed_under, confirmed_at, replaces_id, state)
  VALUES (held.firm_id, held.practice_id, held.id, mask_put.whole_page, mask_put.area, mask_put.reason, false,
          platform.scope_account(), platform.scope_account(), 'file.classify.confirm', clock_timestamp(),
          mask_put.replaces, 'in_force')
  RETURNING m.id INTO made;
  UPDATE files.page_mask AS m SET state = 'replaced'
   WHERE m.firm_id = held.firm_id AND m.id = mask_put.replaces;
  RETURN made;
END
$$;


ALTER FUNCTION files.mask_put(held files.page, reason text, whole_page boolean, area jsonb, replaces uuid) OWNER TO rcm_owner_files;

--
-- Name: mask_settle(files.page, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.mask_settle(held files.page, done uuid) RETURNS TABLE(mask uuid, reason text, whole_page boolean, mask_state text, object_practice uuid, object_token uuid, key_reference uuid)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
BEGIN
  SELECT m.id, m.reason, m.whole_page,
         CASE WHEN EXISTS (SELECT FROM files.page_mask AS o
                            WHERE o.firm_id = held.firm_id AND o.page_id = held.id AND o.state = 'proposed')
              THEN 'proposed' ELSE 'in_force' END
    INTO mask, reason, whole_page, mask_state
    FROM files.page_mask AS m WHERE m.firm_id = held.firm_id AND m.id = done;
  UPDATE files.page AS g
     SET mask_state = mask_settle.mask_state, masked_image = NULL, image_hash = NULL, version = g.version + 1
   WHERE g.firm_id = held.firm_id AND g.id = held.id;
  IF held.unmasked_destroyed_at IS NULL THEN
    UPDATE files.stored_object AS s SET state = 'discarded'
     WHERE s.firm_id = held.firm_id AND s.id = held.masked_image AND s.state = 'stored'
    RETURNING s.practice_id, s.object_token, s.key_reference INTO object_practice, object_token, key_reference;
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.mask_settle(held files.page, done uuid) OWNER TO rcm_owner_files;

--
-- Name: masks_of(uuid, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.masks_of(practice uuid, page uuid) RETURNS TABLE(id uuid, state text, reason text, whole_page boolean, area jsonb, proposed_by_code boolean, confirmed_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  part files.part;
BEGIN
  SELECT p.* INTO part FROM files.page AS g
    JOIN files.part AS p ON p.firm_id = g.firm_id AND p.id = g.part_id
   WHERE g.firm_id = platform.scope_firm() AND g.id = masks_of.page;
  PERFORM files.mask_allowed(masks_of.practice, part);
  RETURN QUERY
  SELECT m.id, m.state, m.reason, m.whole_page, m.area, m.proposed_by_code, m.confirmed_at
    FROM files.page_mask AS m
   WHERE m.firm_id = part.firm_id AND m.page_id = masks_of.page AND m.state IN ('proposed', 'in_force')
   ORDER BY m.id;
END
$$;


ALTER FUNCTION files.masks_of(practice uuid, page uuid) OWNER TO rcm_owner_files;

--
-- Name: object_record(uuid, uuid, uuid, bigint, bytea, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.object_record(received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.received_file := files.check_held(received_file, true);
  made constant uuid := uuidv7();
BEGIN
  INSERT INTO files.stored_object
         (id, firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
  VALUES (made, held.firm_id, files.check_practice(held), 'part', object_record.part, object_record.object_token,
          object_record.size, object_record.content_hash, object_record.key_reference);
  RETURN made;
END
$$;


ALTER FUNCTION files.object_record(received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) OWNER TO rcm_owner_files;

--
-- Name: page_keep_masked(uuid, integer, uuid, bytea); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.page_keep_masked(page uuid, version integer, object uuid, image_hash bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  practice uuid;
  kept integer;
BEGIN
  SELECT o.practice_id INTO practice FROM files.page_open(page_keep_masked.page) AS o;
  -- The image of another record would be lost when that one is erased.
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM files.stored_object AS s
     WHERE s.firm_id = platform.scope_firm() AND s.id = page_keep_masked.object
       AND s.practice_id IS NOT DISTINCT FROM practice
       AND s.owner_type = 'page' AND s.owner_id = page_keep_masked.page
       AND s.state = 'stored' AND s.content_hash = page_keep_masked.image_hash) THEN
    RAISE EXCEPTION 'the image is not of the page' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- A change that is under way is waited for, and the version is looked at after it.
  UPDATE files.page AS g
     SET masked_image = page_keep_masked.object, image_hash = page_keep_masked.image_hash,
         version = g.version + 1
   WHERE g.firm_id = platform.scope_firm() AND g.id = page_keep_masked.page
     AND g.version = page_keep_masked.version AND g.mask_state = 'in_force' AND g.masked_image IS NULL
  RETURNING g.version INTO kept;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the page is not as it was drawn' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN kept;
END
$$;


ALTER FUNCTION files.page_keep_masked(page uuid, version integer, object uuid, image_hash bytea) OWNER TO rcm_owner_files;

--
-- Name: page_mask_guard(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.page_mask_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- The mask that is replaced, and the one in its place.
  was files.page_mask;
  next files.page_mask;
  held files.page;
  is_destroyed boolean;
  covers boolean;
  is_turned boolean;
  right_side numeric;
  lower_side numeric;
  seen_width integer;
  seen_height integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.firm_id, NEW.practice_id, NEW.page_id, NEW.whole_page, NEW.area, NEW.reason,
        NEW.proposed_by_code, NEW.marked_by, NEW.replaces_id)
         IS DISTINCT FROM (OLD.firm_id, OLD.practice_id, OLD.page_id, OLD.whole_page, OLD.area, OLD.reason,
                           OLD.proposed_by_code, OLD.marked_by, OLD.replaces_id) THEN
      RAISE EXCEPTION 'page_mask_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_kept';
    END IF;
    -- Who confirmed it is said once, and a request is written with what it is for.
    IF (OLD.confirmed_by IS NOT NULL
        AND (NEW.confirmed_by, NEW.confirmed_under, NEW.confirmed_at)
              IS DISTINCT FROM (OLD.confirmed_by, OLD.confirmed_under, OLD.confirmed_at))
       OR (NEW.state = OLD.state AND NEW.change_request_id IS DISTINCT FROM OLD.change_request_id) THEN
      RAISE EXCEPTION 'page_mask_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_kept';
    END IF;
    IF NEW.state = OLD.state THEN
      RETURN NEW;
    END IF;
    IF (OLD.state, NEW.state) NOT IN (('proposed', 'in_force'), ('proposed', 'replaced'), ('proposed', 'removed'),
                                      ('in_force', 'replaced'), ('in_force', 'removed')) THEN
      RAISE EXCEPTION 'page_mask_state' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_state';
    END IF;
    IF NEW.state = 'in_force' THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.replaces_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT g.* INTO held FROM files.page AS g WHERE g.firm_id = NEW.firm_id AND g.id = NEW.page_id;
  is_destroyed := held.unmasked_destroyed_at IS NOT NULL;
  IF TG_OP = 'UPDATE' AND NEW.state = 'removed' THEN
    IF OLD.state = 'proposed'
       AND EXISTS (SELECT FROM files.page_mask AS m
                    WHERE m.firm_id = OLD.firm_id AND m.page_id = OLD.page_id AND m.state = 'in_force'
                      AND (m.whole_page
                           OR ((m.area ->> 'left')::numeric <= (OLD.area ->> 'left')::numeric
                               AND (m.area ->> 'top')::numeric <= (OLD.area ->> 'top')::numeric
                               AND (m.area ->> 'left')::numeric + (m.area ->> 'width')::numeric
                                     >= (OLD.area ->> 'left')::numeric + (OLD.area ->> 'width')::numeric
                               AND (m.area ->> 'top')::numeric + (m.area ->> 'height')::numeric
                                     >= (OLD.area ->> 'top')::numeric + (OLD.area ->> 'height')::numeric))) THEN
      RETURN NEW;
    END IF;
    IF is_destroyed THEN
      RAISE EXCEPTION 'page_mask_destroyed_page'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_destroyed_page';
    END IF;
    IF NEW.change_request_id IS NULL OR NEW.change_request_id IS NOT DISTINCT FROM OLD.change_request_id THEN
      RAISE EXCEPTION 'page_mask_removal_needs_change_request'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_removal_needs_change_request';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    next := NEW;
    SELECT m.* INTO was FROM files.page_mask AS m
     WHERE m.firm_id = NEW.firm_id AND m.id = NEW.replaces_id AND m.page_id = NEW.page_id
       AND m.state IN ('proposed', 'in_force');
    IF was.id IS NULL THEN
      RAISE EXCEPTION 'no mask of the page to replace: constraint "page_mask_replaces"'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_replaces';
    END IF;
  ELSE
    was := OLD;
    SELECT m.* INTO next FROM files.page_mask AS m
     WHERE m.firm_id = OLD.firm_id AND m.replaces_id = OLD.id AND m.state IN ('proposed', 'in_force')
     ORDER BY m.state = 'in_force' DESC, m.id LIMIT 1;
  END IF;
  covers := (next.whole_page
            OR ((next.area ->> 'left')::numeric <= (was.area ->> 'left')::numeric
                AND (next.area ->> 'top')::numeric <= (was.area ->> 'top')::numeric
                AND (next.area ->> 'left')::numeric + (next.area ->> 'width')::numeric
                      >= (was.area ->> 'left')::numeric + (was.area ->> 'width')::numeric
                AND (next.area ->> 'top')::numeric + (next.area ->> 'height')::numeric
                      >= (was.area ->> 'top')::numeric + (was.area ->> 'height')::numeric)) IS TRUE;
  -- A step that turns a page turns its masks with it: each keeps its size. One with its sides as
  -- they were lies in the page as it is seen, and one with its sides exchanged in a page whose
  -- sides are exchanged as well, which it is to become.
  right_side := (next.area ->> 'left')::numeric + (next.area ->> 'width')::numeric;
  lower_side := (next.area ->> 'top')::numeric + (next.area ->> 'height')::numeric;
  IF held.turn_corrected IN (90, 270) THEN
    seen_width := held.height;
    seen_height := held.width;
  ELSE
    seen_width := held.width;
    seen_height := held.height;
  END IF;
  is_turned := platform.scope_kind() = 'job'
               AND (((next.area -> 'width', next.area -> 'height') = (was.area -> 'width', was.area -> 'height')
                     AND right_side <= seen_width AND lower_side <= seen_height)
                    OR ((next.area -> 'width', next.area -> 'height') = (was.area -> 'height', was.area -> 'width')
                        AND right_side <= seen_height AND lower_side <= seen_width));

  -- In its place stands a mask in force. A proposal that is turned stays a proposal.
  IF TG_OP = 'UPDATE'
     AND (next.state = 'in_force' OR (next.state = 'proposed' AND was.state = 'proposed' AND is_turned)) IS NOT TRUE THEN
    RAISE EXCEPTION 'page_mask_removal_needs_change_request'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_removal_needs_change_request';
  END IF;
  IF covers THEN
    RETURN NEW;
  END IF;
  IF is_destroyed THEN
    RAISE EXCEPTION 'page_mask_destroyed_page'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_destroyed_page';
  END IF;
  -- What code proposed and nobody has confirmed is corrected by one person, to less as well.
  IF (was.state = 'proposed' OR is_turned
      OR (next.change_request_id IS NOT NULL
          AND next.change_request_id IS DISTINCT FROM was.change_request_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'page_mask_smaller_needs_change_request'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'page_mask_smaller_needs_change_request';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION files.page_mask_guard() OWNER TO rcm_owner_tables;

--
-- Name: page_open(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.page_open(page uuid) RETURNS TABLE(practice_id uuid, part_id uuid, file_page_number integer, width integer, height integer, turn_corrected integer, tilt_corrected numeric, drawing_version text, mask_state text, masked_image uuid, image_hash bytea, unmasked_destroyed_at timestamp with time zone, version integer, restricted_kind text, object uuid, file_kind text, masks jsonb, may_confirm boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT g.practice_id, g.part_id, g.file_page_number, g.width, g.height, g.turn_corrected,
         g.tilt_corrected, g.drawing_version, g.mask_state, g.masked_image, g.image_hash,
         g.unmasked_destroyed_at, g.version, p.restricted_kind, p.object, p.file_kind,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'whole_page', m.whole_page, 'area', m.area)
                                    ORDER BY m.id), '[]')
            FROM files.page_mask AS m
           WHERE m.firm_id = g.firm_id AND m.page_id = g.id AND m.state = 'in_force'),
         coalesce(platform.scope_reaches('file.classify.confirm', p.practice_id), false)
    FROM files.page AS g
    JOIN files.part AS p ON p.firm_id = g.firm_id AND p.id = g.part_id
   WHERE g.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND g.id = page_open.page
     AND files.mask_part_visible(p)
$$;


ALTER FUNCTION files.page_open(page uuid) OWNER TO rcm_owner_files;

--
-- Name: part_download(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_download(part uuid) RETURNS TABLE(practice_id uuid, object uuid, content_hash bytea, file_kind text, document_kind text, is_ready boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT p.practice_id, p.object, p.content_hash, CASE WHEN f.file_kind <> 'zip' THEN f.file_kind END,
         p.document_kind,
         p.state IN ('ready', 'needs_attention') AND p.object IS NOT NULL
         AND NOT EXISTS (
           SELECT FROM files.page AS g
            WHERE g.firm_id = p.firm_id AND g.part_id = p.id
              AND (g.mask_state <> 'none' OR g.page_kind IN ('cheque', 'card')
                   OR EXISTS (SELECT FROM files.page_mask AS m
                               WHERE m.firm_id = g.firm_id AND m.page_id = g.id
                                 AND m.state IN ('proposed', 'in_force'))))
    FROM files.part AS p
    LEFT JOIN files.received_file AS f ON f.firm_id = p.firm_id AND f.id = p.received_file_id
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND p.id = part_download.part
     AND platform.scope_reaches('file.download', p.practice_id)
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;


ALTER FUNCTION files.part_download(part uuid) OWNER TO rcm_owner_files;

--
-- Name: scope_checked(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_checked() RETURNS bytea
    LANGUAGE plpgsql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  carried constant text := current_setting('rcm.scope_head', true);
  practices constant text := current_setting('rcm.scope_practices', true);
  permissions constant text := current_setting('rcm.scope_permissions', true);
  of_firm constant text := current_setting('rcm.scope_permissions_firm', true);
  of_assigned constant text := current_setting('rcm.scope_permissions_assigned', true);
  raw bytea;
  head bytea;
  size integer;
BEGIN
  -- A head of 222 to 285 bytes and a signature of 32, in lower-case hex. (A pattern that
  -- counts the digits itself costs half a millisecond a call.) These tests keep what
  -- follows from raising an error; what decides is the signature.
  IF carried IS NULL OR practices IS NULL OR permissions IS NULL
     OR of_firm IS NULL OR of_assigned IS NULL
     OR length(carried) NOT BETWEEN 508 AND 634 OR length(carried) % 2 = 1
     OR carried !~ '^[0-9a-f]+$' THEN
    RETURN NULL;
  END IF;
  raw := decode(carried, 'hex');
  size := octet_length(raw) - 32;
  head := substring(raw FROM 1 FOR size);
  -- The label and the version of the format first: a value signed for another use is no
  -- scope. The last field says how long it is, and the head ends where it says.
  IF substring(head FROM 1 FOR 6) <> decode('73636f706503', 'hex') OR get_byte(head, 221) <> size - 222 THEN
    RETURN NULL;
  END IF;
  -- The signature: under the present key, or under the one before it while the present
  -- one is younger than an hour. The two sides are compared through a hash, so that the
  -- time of the comparison says nothing about how many bytes of a guess were right.
  IF NOT EXISTS (
    SELECT
      FROM (SELECT k.inner_pad, k.outer_pad,
                   row_number() OVER newest_first AS place,
                   first_value(k.made_at) OVER newest_first AS present_since
              FROM platform.scope_key AS k
            WINDOW newest_first AS (ORDER BY k.made_at DESC, k.id DESC)) AS signing
     WHERE (signing.place = 1
            OR (signing.place = 2 AND signing.present_since > now() - interval '1 hour'))
       AND sha256(sha256(signing.outer_pad || sha256(signing.inner_pad || head)))
           = sha256(substring(raw FROM size + 1))
  ) THEN
    RETURN NULL;
  END IF;
  -- This backend, the start of this transaction and its identifier. A transaction that
  -- has no identifier reads nothing: the writer gives it one.
  IF substring(head FROM 42 FOR 20) IS DISTINCT FROM
     int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id_if_assigned())
  THEN
    RETURN NULL;
  END IF;
  -- The four lists beside the head are the signed ones.
  IF substring(head FROM 62 FOR 144) <> platform.scope_list(practices) || platform.scope_list(permissions)
                                        || platform.scope_list(of_firm) || platform.scope_list(of_assigned) THEN
    RETURN NULL;
  END IF;
  RETURN head;
END
$_$;


ALTER FUNCTION platform.scope_checked() OWNER TO rcm_owner_scope;

--
-- Name: scope_all(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_all() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (get_byte(platform.scope_checked(), 40) = 1);


ALTER FUNCTION platform.scope_all() OWNER TO rcm_owner_scope;

--
-- Name: scope_kind(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_kind() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (ARRAY['staff'::text, 'portal'::text, 'operator'::text, 'job'::text, 'platform'::text, 'link'::text])[get_byte(platform.scope_checked(), 38)];


ALTER FUNCTION platform.scope_kind() OWNER TO rcm_owner_scope;

--
-- Name: scope_practices(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_practices() RETURNS uuid[]
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN CASE WHEN (platform.scope_checked() IS NOT NULL) THEN COALESCE((string_to_array(NULLIF(current_setting('rcm.scope_practices'::text, true), ''::text), ','::text))::uuid[], '{}'::uuid[]) ELSE NULL::uuid[] END;


ALTER FUNCTION platform.scope_practices() OWNER TO rcm_owner_scope;

--
-- Name: part_in_scope(text, boolean, text, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_in_scope(state text, file_state_ok boolean, document_kind text, practice_id uuid) RETURNS boolean
    LANGUAGE sql STABLE PARALLEL RESTRICTED
    RETURN CASE WHEN ((file_state_ok AND (state = ANY (ARRAY['waiting'::text, 'reading'::text, 'ready'::text, 'needs_attention'::text, 'failed'::text]))) IS NOT TRUE) THEN false WHEN ((practice_id IS NULL) IS DISTINCT FROM COALESCE((document_kind = 'insurer_reference_document'::text), false)) THEN false WHEN (practice_id IS NULL) THEN COALESCE((platform.scope_kind() = ANY (ARRAY['staff'::text, 'job'::text])), false) ELSE COALESCE((platform.scope_all() OR (practice_id = ANY (platform.scope_practices()))), false) END;


ALTER FUNCTION files.part_in_scope(state text, file_state_ok boolean, document_kind text, practice_id uuid) OWNER TO rcm_owner_files;

--
-- Name: part_open(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_open(part uuid) RETURNS TABLE(id uuid, practice_id uuid, received_file_id uuid, number integer, document_kind text, restricted_kind text, is_protected boolean, state text, reason text, page_count integer, file_name text, received_at timestamp with time zone, origin text, version integer, kind_state text, kind_confidence numeric)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT p.id, p.practice_id, p.received_file_id, p.number, p.document_kind, p.restricted_kind,
         p.is_protected, p.state, p.reason, p.page_count, p.file_name, p.received_at, p.origin,
         p.version, c.state, c.confidence
    FROM files.part AS p
    LEFT JOIN files.classification_and_link AS c
      ON c.firm_id = p.firm_id AND c.part_id = p.id AND c.subject = 'kind'
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND p.id = part_open.part
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;


ALTER FUNCTION files.part_open(part uuid) OWNER TO rcm_owner_files;

--
-- Name: part_remove(uuid, integer, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_remove(part uuid, version integer, reason text) RETURNS TABLE(removal_id uuid, state_before text, file_now_unlive boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := files.removal_firm();
  held files.part;
BEGIN
  -- Read without a lock for its receipt, whose key comes first, and read again when it is held.
  SELECT p.* INTO held FROM files.part AS p WHERE p.firm_id = firm AND p.id = part_remove.part;
  IF files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(held.practice_id);
  PERFORM files.receipt_held(held.receipt_id);
  held := files.kind_held(part);
  -- What another act did to it in between.
  IF (held.version = part_remove.version AND held.file_state_ok
      AND held.state IN ('ready', 'needs_attention', 'failed')
      AND files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                             held.practice_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  UPDATE files.part AS p SET state = 'removed', version = p.version + 1
   WHERE p.firm_id = firm AND p.id = held.id;
  state_before := held.state;
  INSERT INTO files.removal AS r (firm_id, practice_id, part_id, reason_code, state_before, removed_by, state)
  VALUES (firm, held.practice_id, held.id, part_remove.reason, held.state, platform.scope_account(), 'hidden')
  RETURNING r.id INTO removal_id;
  file_now_unlive := NOT EXISTS (
    SELECT FROM files.part AS p
     WHERE p.firm_id = firm AND p.receipt_id = held.receipt_id
       AND p.state NOT IN ('removed', 'replaced_by_split', 'being_erased'));
  IF file_now_unlive THEN
    PERFORM files.end_live_key(held.receipt_id);
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.part_remove(part uuid, version integer, reason text) OWNER TO rcm_owner_files;

--
-- Name: part_restore(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_restore(removal uuid) RETURNS TABLE(part_id uuid, practice_id uuid, state_now text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := files.removal_firm();
  gone files.removal;
  held files.part;
BEGIN
  -- Read without a lock for the receipt, and read again when all three rows are held.
  SELECT r.* INTO gone FROM files.removal AS r WHERE r.firm_id = firm AND r.id = part_restore.removal;
  SELECT p.* INTO held FROM files.part AS p WHERE p.firm_id = firm AND p.id = gone.part_id;
  -- The gate as it was before the removal: of the kind and the practice, and not of the state.
  IF files.part_visible(gone.state_before, true, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.removal_allowed(held.practice_id);
  PERFORM files.receipt_held(held.receipt_id);
  held := files.kind_held(held.id);
  SELECT r.* INTO gone FROM files.removal AS r WHERE r.firm_id = firm AND r.id = gone.id;
  IF held.file_state_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'quarantined' USING ERRCODE = 'check_violation', CONSTRAINT = 'quarantined';
  END IF;
  IF (gone.state = 'hidden' AND held.state = 'removed') IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  -- A length between two times: a time plus 30 days would depend on the zone of the session.
  IF (clock_timestamp() - gone.removed_at < interval '30 days') IS NOT TRUE THEN
    RAISE EXCEPTION 'too_late' USING ERRCODE = 'check_violation', CONSTRAINT = 'too_late';
  END IF;
  BEGIN
    UPDATE files.received_file_live_key AS k SET is_live = true
     WHERE k.firm_id = firm AND k.id = held.receipt_id AND NOT k.is_live;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'other_receipt_live' USING ERRCODE = 'check_violation', CONSTRAINT = 'other_receipt_live';
  END;
  UPDATE files.part AS p SET state = gone.state_before, version = p.version + 1
   WHERE p.firm_id = firm AND p.id = held.id;
  UPDATE files.removal AS r
     SET state = 'restored', restored_by = platform.scope_account(), restored_at = clock_timestamp(),
         version = r.version + 1
   WHERE r.firm_id = firm AND r.id = gone.id;
  part_id := held.id;
  practice_id := held.practice_id;
  state_now := gone.state_before;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.part_restore(removal uuid) OWNER TO rcm_owner_files;

--
-- Name: restricted_permission(text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.restricted_permission(kind text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN CASE WHEN (kind = 'coverage_answer'::text) THEN 'coverage.answer.open'::text WHEN (kind = ANY (ARRAY['insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text])) THEN 'feeschedule.view'::text ELSE NULL::text END;


ALTER FUNCTION files.restricted_permission(kind text) OWNER TO rcm_owner_files;

--
-- Name: scope_reaches(text, uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_reaches(code text, practice uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (SELECT CASE WHEN (checked.head IS NOT NULL) THEN COALESCE(((scope_reaches.code = ANY (string_to_array(current_setting('rcm.scope_permissions_firm'::text, true), ','::text))) OR ((scope_reaches.practice IS NOT NULL) AND (scope_reaches.code = ANY (string_to_array(current_setting('rcm.scope_permissions_assigned'::text, true), ','::text))) AND ((get_byte(checked.head, 40) = 1) OR ((scope_reaches.practice)::text = ANY (string_to_array(current_setting('rcm.scope_practices'::text, true), ','::text)))))), false) ELSE NULL::boolean END AS "case" FROM (SELECT platform.scope_checked() AS head OFFSET 0) checked);


ALTER FUNCTION platform.scope_reaches(code text, practice uuid) OWNER TO rcm_owner_scope;

--
-- Name: part_visible(text, boolean, text, text, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.part_visible(state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid) RETURNS boolean
    LANGUAGE sql STABLE PARALLEL RESTRICTED
    RETURN CASE WHEN files.part_in_scope(state, file_state_ok, document_kind, practice_id) THEN COALESCE(platform.scope_reaches(CASE WHEN (restricted_kind IS NOT NULL) THEN files.restricted_permission(restricted_kind) WHEN (files.restricted_permission(document_kind) IS NOT NULL) THEN files.restricted_permission(document_kind) WHEN (document_kind = 'insurer_reference_document'::text) THEN 'playbook.view'::text ELSE 'file.view'::text END, practice_id), false) ELSE false END;


ALTER FUNCTION files.part_visible(state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid) OWNER TO rcm_owner_files;

--
-- Name: parts_count(uuid, text[], text[]); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.parts_count(practice uuid, states text[], kinds text[]) RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce(sum(alike.many), 0)::bigint
    FROM (SELECT count(*) AS many
            FROM files.part AS p
           WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
             AND p.practice_id IS NOT DISTINCT FROM parts_count.practice
             AND (parts_count.states IS NULL OR p.state = ANY (parts_count.states))
             AND (parts_count.kinds IS NULL OR p.document_kind = ANY (parts_count.kinds))
           GROUP BY p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id
          HAVING files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
         ) AS alike
$$;


ALTER FUNCTION files.parts_count(practice uuid, states text[], kinds text[]) OWNER TO rcm_owner_files;

--
-- Name: parts_list(uuid, text[], text[], uuid, integer); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.parts_list(practice uuid, states text[], kinds text[], after uuid, "limit" integer) RETURNS TABLE(id uuid, practice_id uuid, document_kind text, restricted_kind text, state text, reason text, page_count integer, received_at timestamp with time zone, origin text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
BEGIN
  IF (parts_list."limit" BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 200 documents' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT p.id, p.practice_id, p.document_kind, p.restricted_kind, p.state, p.reason, p.page_count,
         p.received_at, p.origin
    FROM files.part AS p
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND p.practice_id IS NOT DISTINCT FROM parts_list.practice
     AND (parts_list.states IS NULL OR p.state = ANY (parts_list.states))
     AND (parts_list.kinds IS NULL OR p.document_kind = ANY (parts_list.kinds))
     AND (parts_list.after IS NULL OR p.id < parts_list.after)
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
   ORDER BY p.id DESC
   LIMIT parts_list."limit";
END
$$;


ALTER FUNCTION files.parts_list(practice uuid, states text[], kinds text[], after uuid, "limit" integer) OWNER TO rcm_owner_files;

--
-- Name: read_begin(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_begin(part uuid) RETURNS TABLE(outcome text, reason text, file_kind text, practice uuid, pages jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.part := files.read_held(part, false);
  kind constant text := coalesce(held.file_kind, (SELECT f.file_kind FROM files.received_file AS f
                                                   WHERE f.firm_id = held.firm_id AND f.id = held.received_file_id
                                                     AND f.file_kind <> 'zip'));
BEGIN
  IF held.state NOT IN ('waiting', 'reading', 'failed') OR held.reason IS NOT DISTINCT FROM 'over_plan_limit'
     OR held.page_count IS NULL OR NOT held.file_state_ok THEN
    outcome := 'not_now';
  ELSIF held.state = 'failed' AND held.failed_attempts >= 3 THEN
    outcome := 'needs_person';
  ELSIF kind IS NULL THEN
    outcome := 'not_now';
    reason := 'kind_unknown';
  ELSE
    PERFORM FROM files.page AS g
      WHERE g.firm_id = held.firm_id AND g.part_id = held.id
      ORDER BY g.id
        FOR NO KEY UPDATE;
    outcome := 'begun';
    file_kind := kind;
    practice := held.practice_id;
    SELECT jsonb_agg(jsonb_build_object(
             'id', g.id, 'number', g.file_page_number, 'width', g.width, 'height', g.height,
             'turn', g.turn_corrected, 'tilt', g.tilt_corrected, 'mask_state', g.mask_state,
             'version', g.version,
             'has_text', EXISTS (SELECT FROM files.text_version_page AS x
                                  WHERE x.firm_id = g.firm_id AND x.page_id = g.id),
             'masks', (SELECT coalesce(jsonb_agg(coalesce(m.area, to_jsonb('whole'::text)) ORDER BY m.id), '[]')
                         FROM files.page_mask AS m
                        WHERE m.firm_id = g.firm_id AND m.page_id = g.id AND m.state = 'in_force'))
             ORDER BY g.file_page_number)
      INTO pages
      FROM files.page AS g
     WHERE g.firm_id = held.firm_id AND g.part_id = held.id;
    UPDATE files.part AS p
       SET state = 'reading', reason = NULL, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.read_begin(part uuid) OWNER TO rcm_owner_files;

--
-- Name: read_fail(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_fail(part uuid, reason text) RETURNS TABLE(outcome text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
BEGIN
  IF read_fail.reason IS DISTINCT FROM 'worker_failed' THEN
    RAISE EXCEPTION 'a reading does not fail for this reason' USING ERRCODE = 'check_violation';
  END IF;
  outcome := 'failed';
  attempts := held.failed_attempts + 1;
  UPDATE files.part AS p
     SET state = 'failed', failed_attempts = attempts, reason = read_fail.reason, version = p.version + 1
   WHERE p.firm_id = held.firm_id AND p.id = held.id;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.read_fail(part uuid, reason text) OWNER TO rcm_owner_files;

--
-- Name: read_held(uuid, boolean); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_held(part uuid, reading boolean) RETURNS files.part
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  held files.part;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a document is read under the scope of a step'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM FROM files.received_file AS f
    WHERE f.firm_id = firm
      AND f.id = (SELECT p.received_file_id FROM files.part AS p
                   WHERE p.firm_id = firm AND p.id = read_held.part)
      FOR NO KEY UPDATE;
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = firm AND p.id = read_held.part
      FOR NO KEY UPDATE;
  -- One of another firm and one that is not there have one answer.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the part is not one of the firm' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (platform.scope_all() OR held.practice_id = ANY (platform.scope_practices())) IS NOT TRUE THEN
    RAISE EXCEPTION 'the part is not one of the practices of the scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.practice_id IS NULL THEN
    RAISE EXCEPTION 'the practice of the part is not known' USING ERRCODE = 'check_violation';
  END IF;
  IF reading AND held.state <> 'reading' THEN
    RAISE EXCEPTION 'part_not_reading' USING ERRCODE = 'check_violation', CONSTRAINT = 'part_not_reading';
  END IF;
  RETURN held;
END
$$;


ALTER FUNCTION files.read_held(part uuid, reading boolean) OWNER TO rcm_owner_files;

--
-- Name: read_object(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_object(part uuid) RETURNS TABLE(object_token uuid, key_reference uuid, content_hash bytea, state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  held constant files.part := files.read_held(part, true);
BEGIN
  RETURN QUERY
  SELECT s.object_token, s.key_reference, s.content_hash, s.state
    FROM files.stored_object AS s
   WHERE s.firm_id = held.firm_id AND s.id = held.object;
END
$$;


ALTER FUNCTION files.read_object(part uuid) OWNER TO rcm_owner_files;

--
-- Name: read_release(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_release(part uuid) RETURNS TABLE(outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held files.part;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a document is let go only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = read_release.part
      FOR NO KEY UPDATE;
  -- The gate shows nobody what is held: it is asked who could open this document otherwise.
  IF files.part_visible(CASE held.state WHEN 'held' THEN 'ready' ELSE held.state END, held.file_state_ok,
                        held.restricted_kind, held.document_kind, held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a document is let go only by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF held.state <> 'held' OR held.reason IS DISTINCT FROM 'card_data' THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = held.firm_id AND g.part_id = held.id
    ORDER BY g.id
      FOR NO KEY UPDATE;
  IF EXISTS (SELECT FROM files.page AS g
               JOIN files.page_mask AS m ON m.firm_id = g.firm_id AND m.page_id = g.id
              WHERE g.firm_id = held.firm_id AND g.part_id = held.id AND m.state = 'proposed') THEN
    outcome := 'not_now';
  ELSE
    UPDATE files.part AS p
       SET state = 'waiting', reason = 'reader_down', version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    outcome := 'released';
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.read_release(part uuid) OWNER TO rcm_owner_files;

--
-- Name: read_store(uuid, jsonb); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.read_store(part uuid, reading jsonb) RETURNS TABLE(outcome text, text_version uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
  pages constant jsonb := reading -> 'pages';
  -- Of the version before this one, if there is any.
  earlier files.text_version;
BEGIN
  IF jsonb_typeof(pages) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'a reading tells of its pages' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM FROM files.page AS g
    WHERE g.firm_id = held.firm_id AND g.part_id = held.id
    ORDER BY g.id
      FOR NO KEY UPDATE;
  -- Whoever changed a page meanwhile may have masked what was read of it, or have decided on the
  -- mask for which it was left out: `waiting` names the pages that were.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, version integer)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = t.id
              WHERE g.version IS DISTINCT FROM t.version)
     OR EXISTS (SELECT FROM jsonb_array_elements_text(reading -> 'waiting') AS w (id)
                  JOIN files.page AS g ON g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = w.id::uuid
                 WHERE g.mask_state <> 'proposed') THEN
    RAISE EXCEPTION 'page_changed' USING ERRCODE = 'check_violation', CONSTRAINT = 'page_changed';
  END IF;
  -- Each page of the document is told once, and none of another one. A page that waits for a
  -- person with a mask is not read, and nothing is told of it.
  IF (SELECT count(*) <> count(DISTINCT t.id) FROM jsonb_to_recordset(pages) AS t (id uuid))
     OR EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid)
                       FULL JOIN (SELECT g.id, g.mask_state FROM files.page AS g
                                   WHERE g.firm_id = held.firm_id AND g.part_id = held.id) AS g ON g.id = t.id
                 WHERE g.id IS NULL OR (t.id IS NULL) IS DISTINCT FROM (g.mask_state = 'proposed')) THEN
    RAISE EXCEPTION 'a reading does not tell of every page once' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (turn integer, outcome text, text_source text, text_page jsonb,
                                                         proposals jsonb, flags jsonb)
              WHERE (t.turn IN (0, 90, 180, 270)
                     AND CASE WHEN jsonb_typeof(t.proposals) = 'array' AND jsonb_typeof(t.flags) = 'array' THEN
                           CASE t.outcome
                             WHEN 'read' THEN t.text_page IS NOT NULL AND t.proposals = '[]'
                                              AND t.text_source IN ('text_layer', 'scan')
                                              AND jsonb_array_length(t.flags) <= 1
                             WHEN 'blank' THEN t.text_page IS NULL AND t.proposals = '[]'
                                               AND t.text_source IS NULL AND t.flags = '[]'
                             WHEN 'proposed' THEN t.text_page IS NULL AND t.proposals <> '[]'
                                                  AND t.text_source IS NULL AND t.flags = '[]'
                           END
                         END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'a page is read, blank or proposed to be masked' USING ERRCODE = 'check_violation';
  END IF;
  -- The object of a text is of its page alone: it goes with the page.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, outcome text, text_page jsonb)
              WHERE t.outcome = 'read'
                AND NOT EXISTS (SELECT FROM files.stored_object AS s
                                 WHERE s.firm_id = held.firm_id AND s.id = (t.text_page ->> 'object')::uuid
                                   AND s.practice_id = held.practice_id
                                   AND s.owner_type = 'text_page' AND s.owner_id = t.id)) THEN
    RAISE EXCEPTION 'a text has no object of its own' USING ERRCODE = 'check_violation';
  END IF;
  -- An area is of the page as it lies after its turn, whose sides are swapped on its side.
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer, proposals jsonb)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
              CROSS JOIN jsonb_to_recordset(t.proposals) AS p (kind text, area jsonb)
              WHERE (p.kind IN ('cheque', 'card')
                     AND (p.area ->> 'left')::numeric + (p.area ->> 'width')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.height ELSE g.width END
                     AND (p.area ->> 'top')::numeric + (p.area ->> 'height')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.width ELSE g.height END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'what is proposed is not a cheque or a card within its page' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer, flags jsonb)
               JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
              CROSS JOIN jsonb_array_elements(t.flags) AS f (flag)
              WHERE (CASE WHEN jsonb_typeof(f.flag) = 'object' THEN f.flag - '{kind,region}'::text[] = '{}' END
                     AND f.flag ->> 'kind' = 'hidden_or_differing_text'
                     AND (f.flag -> 'region' ->> 'left')::numeric + (f.flag -> 'region' ->> 'width')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.height ELSE g.width END
                     AND (f.flag -> 'region' ->> 'top')::numeric + (f.flag -> 'region' ->> 'height')::numeric
                           <= CASE WHEN t.turn IN (90, 270) THEN g.width ELSE g.height END) IS NOT TRUE) THEN
    RAISE EXCEPTION 'a flag of a page is not of its text and within it' USING ERRCODE = 'check_violation';
  END IF;

  -- The masks of a page move with it. The new one is there before the old one goes, and can lie
  -- where another one still does: that each area is masked once is asked when all of them moved.
  SET CONSTRAINTS files.page_mask_in_force_once DEFERRED;
  INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code,
                               marked_by, confirmed_by, confirmed_under, confirmed_at, replaces_id, state)
  SELECT m.firm_id, m.practice_id, m.page_id, false, moved.area, m.reason, m.proposed_by_code,
         m.marked_by, m.confirmed_by, m.confirmed_under, m.confirmed_at, m.id, m.state
    FROM jsonb_to_recordset(pages) AS t (id uuid, turn integer)
    JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
    JOIN files.page_mask AS m ON m.firm_id = g.firm_id AND m.page_id = g.id
         AND m.state IN ('proposed', 'in_force') AND NOT m.whole_page
   CROSS JOIN LATERAL (
     SELECT files.area_turned(m.area, (t.turn - g.turn_corrected + 360) % 360,
                              CASE WHEN g.turn_corrected IN (90, 270) THEN g.height ELSE g.width END,
                              CASE WHEN g.turn_corrected IN (90, 270) THEN g.width ELSE g.height END)) AS moved (area)
   WHERE moved.area <> m.area;
  UPDATE files.page_mask AS m
     SET state = 'replaced'
   WHERE m.firm_id = held.firm_id AND m.state IN ('proposed', 'in_force')
     AND m.page_id IN (SELECT t.id FROM jsonb_to_recordset(pages) AS t (id uuid))
     AND EXISTS (SELECT FROM files.page_mask AS n WHERE n.firm_id = m.firm_id AND n.replaces_id = m.id);

  INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, state)
  SELECT held.firm_id, held.practice_id, t.id, false, p.area, p.kind, true, 'proposed'
    FROM jsonb_to_recordset(pages) AS t (id uuid, proposals jsonb)
   CROSS JOIN jsonb_to_recordset(t.proposals) AS p (kind text, area jsonb);

  UPDATE files.page AS g
     SET turn_corrected = t.turn,
         drawing_version = t.drawing_version,
         text_source = coalesce(t.text_source, 'none'),
         reading_confidence = (t.text_page ->> 'confidence')::numeric,
         mask_state = CASE t.outcome WHEN 'proposed' THEN 'proposed' ELSE g.mask_state END,
         -- What shows a cheque or a card stays one, and a card says more.
         page_kind = CASE
           WHEN g.page_kind = 'card' OR t.proposals @> '[{"kind": "card"}]' THEN 'card'
           WHEN g.page_kind = 'cheque' OR t.outcome = 'proposed' THEN 'cheque'
           WHEN t.outcome = 'blank' THEN 'blank_or_separator'
           ELSE g.page_kind END,
         -- The image that was kept of the page lies the old way. Its object stays.
         masked_image = CASE t.turn WHEN g.turn_corrected THEN g.masked_image END,
         image_hash = CASE t.turn WHEN g.turn_corrected THEN g.image_hash END,
         version = g.version + 1
    FROM jsonb_to_recordset(pages) AS t (
           id uuid, turn integer, drawing_version text, outcome text, text_source text, text_page jsonb,
           proposals jsonb)
   WHERE g.firm_id = held.firm_id AND g.id = t.id;

  INSERT INTO files.text_page (id, firm_id, practice_id, page_id, content_hash, object, not_read_areas,
                               restricted_kind, is_protected)
  SELECT x.id, held.firm_id, held.practice_id, g.id, x.content_hash, x.object, x.not_read_areas,
         g.restricted_kind, g.is_protected
    FROM jsonb_to_recordset(pages) AS t (id uuid, text_page jsonb)
    JOIN files.page AS g ON g.firm_id = held.firm_id AND g.id = t.id
   CROSS JOIN jsonb_to_record(t.text_page) AS x (id uuid, object uuid, content_hash bytea, not_read_areas jsonb)
   WHERE t.text_page IS NOT NULL;

  IF EXISTS (SELECT FROM jsonb_to_recordset(pages) AS t (proposals jsonb)
              WHERE t.proposals @> '[{"kind": "card"}]') THEN
    UPDATE files.part AS p
       SET state = 'held', reason = 'card_data', failed_attempts = 0, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    UPDATE files.received_file AS f
       SET state = 'held_unread', version = f.version + 1
     WHERE f.firm_id = held.firm_id AND f.id = held.received_file_id AND f.state IN ('sealed', 'to_be_sorted');
    outcome := 'held';
  ELSE
    SELECT v.* INTO earlier FROM files.text_version AS v
      WHERE v.firm_id = held.firm_id AND v.part_id = held.id
      ORDER BY v.version_number DESC LIMIT 1;
    text_version := uuidv7();
    INSERT INTO files.text_version (id, firm_id, practice_id, part_id, version_number, content_hash, made_by,
                                    reader_version, previous_id)
    SELECT text_version, held.firm_id, held.practice_id, held.id, coalesce(earlier.version_number, 0) + 1,
           r.content_hash, 'reading', r.reader_version, earlier.id
      FROM jsonb_to_record(reading) AS r (content_hash bytea, reader_version text);
    INSERT INTO files.text_version_page (text_version_id, page_id, text_page_id, raw_picture_hash, firm_id, practice_id)
    SELECT text_version, t.id, x.id, x.raw_picture_hash, held.firm_id, held.practice_id
      FROM jsonb_to_recordset(pages) AS t (id uuid, text_page jsonb)
     CROSS JOIN jsonb_to_record(t.text_page) AS x (id uuid, raw_picture_hash bytea)
     WHERE t.text_page IS NOT NULL;
    INSERT INTO files.text_flag (firm_id, practice_id, part_id, page_id, region, text_version_id, flag_kind, raised_by, state)
    SELECT held.firm_id, held.practice_id, held.id, t.id, f.region, text_version, f.kind, 'embedded_text_comparison', 'open'
      FROM jsonb_to_recordset(pages) AS t (id uuid, flags jsonb)
     CROSS JOIN jsonb_to_recordset(t.flags) AS f (kind text, region jsonb);
    UPDATE files.part AS p
       SET state = 'ready', reason = NULL, failed_attempts = 0, version = p.version + 1
     WHERE p.firm_id = held.firm_id AND p.id = held.id;
    outcome := 'ready';
  END IF;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.read_store(part uuid, reading jsonb) OWNER TO rcm_owner_files;

--
-- Name: receipt_held(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.receipt_held(receipt uuid) RETURNS files.received_file
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held files.received_file;
BEGIN
  PERFORM FROM files.received_file_live_key AS k
    WHERE k.firm_id = platform.scope_firm() AND k.id = receipt_held.receipt
      FOR NO KEY UPDATE;
  SELECT f.* INTO held FROM files.received_file AS f
    WHERE f.firm_id = platform.scope_firm() AND f.receipt_id = receipt_held.receipt
      FOR NO KEY UPDATE;
  RETURN held;
END
$$;


ALTER FUNCTION files.receipt_held(receipt uuid) OWNER TO rcm_owner_files;

--
-- Name: receive_file(uuid, uuid, uuid, bytea, bytea, bigint, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.receive_file(upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text) RETURNS TABLE(outcome text, receipt uuid, earlier_received_at timestamp with time zone, earlier_account uuid, earlier_practice uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
-- A name without its owner is the column's: every argument is written with the function's.
#variable_conflict use_column
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
BEGIN
  -- The owner passes by the policies that ask this of a login, so it is asked here.
  IF platform.scope_is_of_staff() IS NOT TRUE OR firm IS NULL OR person IS NULL THEN
    RAISE EXCEPTION 'a file is received under the scope of a person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Another person's upload, another firm's and one that is not there have one answer.
  IF NOT EXISTS (
       SELECT FROM files.upload AS u
        WHERE u.firm_id = firm AND u.account_id = person AND u.id = receive_file.upload
          AND u.state = 'open' AND u.bytes_stored = u.declared_size
          AND u.declared_size = receive_file.size) THEN
    RAISE EXCEPTION 'the upload is not one that can be completed'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- Another transaction that receives the same bytes is waited for: one of the two is first.
  INSERT INTO files.received_file_live_key AS k (firm_id, content_hash)
  VALUES (firm, receive_file.keyed_hash)
  ON CONFLICT (firm_id, content_hash) WHERE is_live DO NOTHING
  RETURNING k.id INTO receipt;
  IF NOT FOUND THEN
    outcome := 'duplicate';
    SELECT f.received_at, f.origin_account_id, u.practice_id
      INTO earlier_received_at, earlier_account, earlier_practice
      FROM files.received_file_live_key AS k
      JOIN files.received_file AS f ON f.firm_id = k.firm_id AND f.receipt_id = k.id
      LEFT JOIN files.upload AS u ON u.firm_id = f.firm_id AND u.id = f.upload_id
     WHERE k.firm_id = firm AND k.content_hash = receive_file.keyed_hash AND k.is_live;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO files.received_file (id, firm_id, receipt_id, upload_id, content_hash, size, file_name, origin,
                                   origin_account_id, earlier_receipt_id, object, state)
  VALUES (receive_file.received_file, firm, receipt, receive_file.upload, receive_file.content_hash, receive_file.size,
          receive_file.file_name, 'upload', person,
          (SELECT k.id FROM files.received_file_live_key AS k
            WHERE k.firm_id = firm AND k.content_hash = receive_file.keyed_hash AND NOT k.is_live
            ORDER BY k.id DESC LIMIT 1),
          receive_file.object, 'received');
  outcome := 'received';
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.receive_file(upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text) OWNER TO rcm_owner_files;

--
-- Name: removal_allowed(uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.removal_allowed(practice uuid) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF platform.scope_reaches('file.remove', practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'files are removed by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;


ALTER FUNCTION files.removal_allowed(practice uuid) OWNER TO rcm_owner_files;

--
-- Name: removal_firm(); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.removal_firm() RETURNS uuid
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'files are removed by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN platform.scope_firm();
END
$$;


ALTER FUNCTION files.removal_firm() OWNER TO rcm_owner_files;

--
-- Name: removals_of(uuid, integer); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.removals_of(practice uuid, "limit" integer) RETURNS TABLE(id uuid, part_id uuid, practice_id uuid, document_kind text, page_count integer, received_at timestamp with time zone, file_name text, reason_code text, removed_at timestamp with time zone, removed_by uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := files.removal_firm();
BEGIN
  PERFORM files.removal_allowed(removals_of.practice);
  IF (removals_of."limit" BETWEEN 1 AND 100) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 100 removals' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT r.id, r.part_id, p.practice_id, p.document_kind, p.page_count, p.received_at, p.file_name,
         r.reason_code, r.removed_at, r.removed_by
    FROM files.removal AS r
    JOIN files.part AS p ON p.firm_id = r.firm_id AND p.id = r.part_id AND p.state = 'removed'
   WHERE r.firm_id = firm AND r.state = 'hidden'
     AND p.practice_id IS NOT DISTINCT FROM removals_of.practice
     AND files.part_visible(r.state_before, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
   ORDER BY r.id DESC
   LIMIT removals_of."limit";
END
$$;


ALTER FUNCTION files.removals_of(practice uuid, "limit" integer) OWNER TO rcm_owner_files;

--
-- Name: retention_guard(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.retention_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- The period that this one takes the place of; that of the product where there is none.
  was constant integer := coalesce(
    (SELECT r.years FROM files.retention_rule AS r
      WHERE r.firm_id = NEW.firm_id AND r.document_kind = NEW.document_kind AND r.id <> NEW.id
        AND r.state IN ('in_force', 'replaced')
      ORDER BY r.version_number DESC LIMIT 1), 7);
BEGIN
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
         AND ((NEW.firm_id, NEW.document_kind, NEW.years, NEW.version_number, NEW.previous_years)
                IS DISTINCT FROM (OLD.firm_id, OLD.document_kind, OLD.years, OLD.version_number, OLD.previous_years)
              OR (NEW.state <> OLD.state
                  AND (OLD.state, NEW.state) NOT IN (('waiting', 'in_force'), ('waiting', 'cancelled'),
                                                     ('in_force', 'replaced'))))) THEN
    RAISE EXCEPTION 'retention_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_kept';
  END IF;
  IF NEW.change_request_id IS NULL
     AND (NEW.years < NEW.previous_years OR (NEW.state = 'in_force' AND NEW.years < was)) THEN
    RAISE EXCEPTION 'retention_two_people'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_two_people';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION files.retention_guard() OWNER TO rcm_owner_tables;

--
-- Name: retention_in_force(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.retention_in_force() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM files.retention_rule AS r
                  WHERE r.firm_id = OLD.firm_id AND r.document_kind = OLD.document_kind
                    AND r.state = 'in_force') THEN
    RAISE EXCEPTION 'retention_in_force'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_in_force';
  END IF;
  RETURN NULL;
END
$$;


ALTER FUNCTION files.retention_in_force() OWNER TO rcm_owner_tables;

--
-- Name: retention_lengthen(text, integer); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.retention_lengthen(kind text, years integer) RETURNS TABLE(version_number integer, was integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := platform.scope_firm();
  request uuid;
BEGIN
  IF (platform.scope_is_of_staff() AND platform.scope_reaches('file.retention.manage', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'a period is made longer by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- What is replaced is read as it is replaced: another person can have changed it just now. Its
  -- confirmation stays valid for the longer period (FR-P4-107).
  UPDATE files.retention_rule AS r SET state = 'replaced'
   WHERE r.firm_id = firm AND r.document_kind = retention_lengthen.kind AND r.state = 'in_force'
  RETURNING r.years, r.change_request_id INTO retention_lengthen.was, request;
  retention_lengthen.was := coalesce(retention_lengthen.was, files.retention_years(firm, kind));
  IF (retention_lengthen.years > retention_lengthen.was) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_longer' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_longer';
  END IF;
  INSERT INTO files.retention_rule AS r
         (firm_id, document_kind, years, version_number, previous_years, changed_by, change_request_id,
          in_force_from, state)
  SELECT firm, retention_lengthen.kind, retention_lengthen.years, coalesce(max(v.version_number), 0) + 1,
         retention_lengthen.was, platform.scope_account(), request, clock_timestamp(), 'in_force'
    FROM files.retention_rule AS v
   WHERE v.firm_id = firm AND v.document_kind = retention_lengthen.kind
  RETURNING r.version_number INTO retention_lengthen.version_number;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.retention_lengthen(kind text, years integer) OWNER TO rcm_owner_files;

--
-- Name: retention_versions(text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.retention_versions(kind text) RETURNS TABLE(document_kind text, version_number integer, years integer, previous_years integer, changed_by uuid, change_request_id uuid, in_force_from timestamp with time zone, state text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT r.document_kind, r.version_number, r.years, r.previous_years, r.changed_by, r.change_request_id,
         r.in_force_from, r.state
    FROM files.retention_rule AS r
   WHERE r.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND platform.scope_reaches('file.retention.manage', NULL)
     AND (retention_versions.kind IS NULL OR r.document_kind = retention_versions.kind)
   ORDER BY r.document_kind, r.version_number
$$;


ALTER FUNCTION files.retention_versions(kind text) OWNER TO rcm_owner_files;

--
-- Name: retention_years(uuid, text); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.retention_years(firm uuid, kind text) RETURNS integer
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() IN ('staff', 'job') AND retention_years.firm = platform.scope_firm()) IS NOT TRUE THEN
    RAISE EXCEPTION 'a period is that of the firm of the scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce((SELECT r.years FROM files.retention_rule AS r
                    WHERE r.firm_id = retention_years.firm AND r.document_kind = retention_years.kind
                      AND r.state = 'in_force'), 7);
END
$$;


ALTER FUNCTION files.retention_years(firm uuid, kind text) OWNER TO rcm_owner_files;

--
-- Name: stored_object_state_guard(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.stored_object_state_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.state = 'discarded' AND NEW.state <> 'discarded' THEN
    RAISE EXCEPTION 'stored_object_discarded_final'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stored_object_discarded_final';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION files.stored_object_state_guard() OWNER TO rcm_owner_tables;

--
-- Name: text_object_record(uuid, uuid, uuid, bigint, bytea, uuid); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.text_object_record(part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant files.part := files.read_held(part, true);
  made constant uuid := uuidv7();
BEGIN
  IF NOT EXISTS (SELECT FROM files.page AS g
                  WHERE g.firm_id = held.firm_id AND g.part_id = held.id AND g.id = text_object_record.page) THEN
    RAISE EXCEPTION 'the page is not one of the part' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO files.stored_object
         (id, firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
  VALUES (made, held.firm_id, held.practice_id, 'text_page', text_object_record.page, text_object_record.object_token,
          text_object_record.size, text_object_record.content_hash, text_object_record.key_reference);
  RETURN made;
END
$$;


ALTER FUNCTION files.text_object_record(part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) OWNER TO rcm_owner_files;

--
-- Name: text_version_in_force(); Type: FUNCTION; Schema: files; Owner: rcm_owner_tables
--

CREATE FUNCTION files.text_version_in_force() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE files.text_version_state AS s
     SET state = 'superseded', changed_at = clock_timestamp()
   WHERE s.firm_id = NEW.firm_id AND s.part_id = NEW.part_id AND s.state = 'current';
  INSERT INTO files.text_version_state (text_version_id, firm_id, practice_id, part_id, state)
  VALUES (NEW.id, NEW.firm_id, NEW.practice_id, NEW.part_id, 'current');
  RETURN NULL;
END
$$;


ALTER FUNCTION files.text_version_in_force() OWNER TO rcm_owner_tables;

--
-- Name: ticket_issue(uuid, bytea, bytea, interval); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval) RETURNS TABLE(ticket uuid, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
  wanted record;
BEGIN
  SELECT d.practice_id, d.is_ready INTO wanted FROM files.part_download(ticket_issue.part) AS d;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF wanted.is_ready IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  RETURN QUERY
  INSERT INTO files.ticket AS t
         (firm_id, practice_id, ticket_hash, account_id, part_id, file_hash, purpose, issued_at, expires_at, state)
  VALUES (platform.scope_firm(), wanted.practice_id, ticket_issue.hash, platform.scope_account(), ticket_issue.part,
          ticket_issue.file_hash, 'single_document', moment, moment + ticket_issue.lasts, 'issued')
  RETURNING t.id, t.expires_at;
END
$$;


ALTER FUNCTION files.ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval) OWNER TO rcm_owner_files;

--
-- Name: ticket_take(uuid, bytea); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.ticket_take(practice uuid, hash bytea) RETURNS TABLE(outcome text, ticket uuid, part uuid, file_hash bytea, content_hash bytea, object uuid, file_kind text, document_kind text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  ready boolean;
BEGIN
  UPDATE files.ticket AS t SET state = 'used', used_at = clock_timestamp()
   WHERE t.firm_id = platform.scope_firm() AND t.ticket_hash = ticket_take.hash
     AND t.account_id = platform.scope_account() AND t.practice_id IS NOT DISTINCT FROM ticket_take.practice
     AND t.state = 'issued' AND t.expires_at > clock_timestamp()
  RETURNING t.id, t.part_id, t.file_hash INTO ticket, part, file_hash;
  IF NOT FOUND THEN
    SELECT CASE t.state WHEN 'used' THEN 'used' ELSE 'expired' END, t.id, t.part_id, t.file_hash
      INTO outcome, ticket, part, file_hash
      FROM files.ticket AS t
     WHERE t.firm_id = platform.scope_firm() AND t.ticket_hash = ticket_take.hash
       AND t.account_id = platform.scope_account() AND t.practice_id IS NOT DISTINCT FROM ticket_take.practice;
    outcome := coalesce(outcome, 'unknown');
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT d.is_ready, d.content_hash, d.object, d.file_kind, d.document_kind
    INTO ready, content_hash, object, file_kind, document_kind
    FROM files.part_download(part) AS d;
  outcome := CASE WHEN ready THEN 'taken' ELSE 'hidden' END;
  RETURN NEXT;
END
$$;


ALTER FUNCTION files.ticket_take(practice uuid, hash bytea) OWNER TO rcm_owner_files;

--
-- Name: upload_bytes_awaited(); Type: FUNCTION; Schema: files; Owner: rcm_owner_files
--

CREATE FUNCTION files.upload_bytes_awaited() RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := CASE WHEN platform.scope_is_of_staff() THEN platform.scope_firm() END;
BEGIN
  IF firm IS NULL THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(substr(uuid_send(firm), 9, 4)::integer, substr(uuid_send(firm), 13, 4)::integer);
  -- A statement of its own, which sees what was committed while the lock was waited for.
  RETURN (SELECT coalesce(sum(u.declared_size - u.bytes_stored), 0)::bigint
            FROM files.upload AS u
           WHERE u.firm_id = firm AND u.state = 'open' AND u.expires_at > clock_timestamp());
END
$$;


ALTER FUNCTION files.upload_bytes_awaited() OWNER TO rcm_owner_files;

--
-- Name: operator_table_version; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.operator_table_version (
    id uuid DEFAULT uuidv7() NOT NULL,
    operator_table text NOT NULL,
    version integer NOT NULL,
    owner uuid NOT NULL,
    source text NOT NULL,
    applies_from date NOT NULL,
    covers_from date,
    covers_to date,
    last_reviewed_on date,
    prepared_by uuid NOT NULL,
    released_by uuid,
    change_request uuid,
    released_at timestamp with time zone,
    state text NOT NULL,
    CONSTRAINT operator_table_version_applies CHECK (isfinite(applies_from)),
    CONSTRAINT operator_table_version_covers CHECK ((((covers_from IS NULL) = (covers_to IS NULL)) AND (covers_from <= covers_to) AND isfinite(covers_from) AND isfinite(covers_to))),
    CONSTRAINT operator_table_version_number CHECK (((version >= 1) AND (version <= 1000000))),
    CONSTRAINT operator_table_version_released CHECK ((((state = 'released'::text) = (released_by IS NOT NULL)) AND ((state = 'released'::text) = (released_at IS NOT NULL)))),
    CONSTRAINT operator_table_version_source CHECK (((length(source) >= 1) AND (length(source) <= 1000))),
    CONSTRAINT operator_table_version_state CHECK ((state = ANY (ARRAY['draft'::text, 'released'::text]))),
    CONSTRAINT operator_table_version_two_people CHECK ((released_by <> prepared_by))
);


ALTER TABLE platform.operator_table_version OWNER TO rcm_owner_tables;

--
-- Name: answering_version(text, date, date); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (SELECT v.id FROM platform.operator_table_version v WHERE ((v.operator_table = answering_version.list_key) AND (v.state = 'released'::text) AND (v.applies_from <= answering_version.as_of_day) AND (answering_version.fact_day IS NOT NULL) AND ((v.covers_from IS NULL) OR ((answering_version.fact_day >= v.covers_from) AND (answering_version.fact_day <= v.covers_to)))) ORDER BY v.covers_from DESC NULLS LAST, v.version DESC LIMIT 1);


ALTER FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date) OWNER TO rcm_owner_scope;

--
-- Name: assignee_held(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.assignee_held(account uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('practice.assign', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'practices are assigned by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF assignee_held.account IS NULL THEN
    RAISE EXCEPTION 'the user is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Nobody changes their own (FR-P2-085).
  IF (assignee_held.account <> platform.scope_account()) IS NOT TRUE THEN
    RAISE EXCEPTION 'own_rights' USING ERRCODE = 'check_violation', CONSTRAINT = 'own_rights';
  END IF;
  -- A state that was changed while this waited is the one that counts.
  PERFORM FROM identity.account AS a
    WHERE a.id = assignee_held.account AND a.firm_id = (SELECT platform.scope_firm())
      AND a.kind = 'firm_user' AND a.state <> 'deactivated'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;


ALTER FUNCTION platform.assignee_held(account uuid) OWNER TO rcm_owner_access;

--
-- Name: audit_action_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.audit_action_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'an action is never taken off the list: retire it'
        USING ERRCODE = 'restrict_violation';
    ELSIF NEW.code <> OLD.code OR NEW.class <> OLD.class THEN
      RAISE EXCEPTION 'an action keeps its code and its class: give what is new a code of its own'
        USING ERRCODE = 'restrict_violation';
    ELSIF NOT (NEW.detail_keys @> OLD.detail_keys) THEN
      RAISE EXCEPTION 'an action keeps its detail keys: old events hold them'
        USING ERRCODE = 'restrict_violation';
    ELSIF OLD.retired AND NOT NEW.retired THEN
      RAISE EXCEPTION 'a retired action stays retired: give what is new a code of its own'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.audit_action_kept() OWNER TO rcm_owner_tables;

--
-- Name: audit_append(text, text, uuid, text, uuid, uuid, integer, jsonb, integer, integer, bytea, uuid, text, integer, jsonb, uuid, uuid, inet, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_audit
--

CREATE FUNCTION platform.audit_append(action text, outcome text, practice uuid DEFAULT NULL::uuid, record_type text DEFAULT NULL::text, record uuid DEFAULT NULL::uuid, patient uuid DEFAULT NULL::uuid, page_number integer DEFAULT NULL::integer, records jsonb DEFAULT NULL::jsonb, version_before integer DEFAULT NULL::integer, version_after integer DEFAULT NULL::integer, content_hash bytea DEFAULT NULL::bytea, second_person uuid DEFAULT NULL::uuid, reason_code text DEFAULT NULL::text, record_count integer DEFAULT NULL::integer, detail jsonb DEFAULT NULL::jsonb, session uuid DEFAULT NULL::uuid, job uuid DEFAULT NULL::uuid, source_address inet DEFAULT NULL::inet, country text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
-- The names of the arguments are names of columns too. A name without its owner is the
-- column's, so every argument is written with the name of the function.
#variable_conflict use_column
<<append>>
DECLARE
  firm constant uuid := platform.scope_firm();
  event constant uuid := uuidv7();
  moment constant timestamp with time zone := clock_timestamp();
  uuid_text constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  listed record;
  part record;
  named record;
  part_practice uuid;
  parts integer := 0;
BEGIN
  IF append.firm IS NULL THEN
    RAISE EXCEPTION 'an audit event is written under a scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The job: in the scope of a job its own firm's and its own person's, who is not there and
  -- has no session. In any other scope there is none, and the session is that of the scope,
  -- or none where it has none. Under the platform nothing is written.
  IF (CASE platform.scope_kind()
        WHEN 'job' THEN audit_append.session IS NULL
          AND EXISTS (SELECT FROM identity.job AS j
                       WHERE j.firm_id = append.firm AND j.id = audit_append.job
                         AND j.started_by = platform.scope_account())
        WHEN 'platform' THEN false
        ELSE audit_append.job IS NULL
          AND audit_append.session IS NOT DISTINCT FROM platform.scope_session()
      END) IS NOT TRUE THEN
    RAISE EXCEPTION 'the job or the session is not one of the scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.class, a.detail_keys INTO listed FROM audit.action AS a WHERE a.code = audit_append.action;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the action is not on the list' USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- A practice: one of the scope's firm, which the scope holds.
  IF audit_append.practice IS NOT NULL AND NOT (
       EXISTS (SELECT FROM identity.practice AS p
                WHERE p.firm_id = append.firm AND p.id = audit_append.practice)
       AND (platform.scope_all() OR audit_append.practice = ANY (platform.scope_practices()))) THEN
    RAISE EXCEPTION 'the practice is not one of the scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (audit_append.record IS NULL) <> (audit_append.record_type IS NULL)
     OR (audit_append.patient IS NOT NULL
         AND (audit_append.record IS NULL OR audit_append.practice IS NULL))
     OR (audit_append.practice IS NULL
         AND EXISTS (SELECT FROM audit.record_type AS t
                      WHERE t.code = audit_append.record_type AND t.of_practice)) THEN
    RAISE EXCEPTION 'a record has its type, a patient its record, and both their practice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A practice is named under itself and a patient as the patient of the event, or the
  -- scope's hold on practices would be walked around by naming one as a record.
  IF (audit_append.record_type = 'practice' AND audit_append.record <> audit_append.practice)
     OR (audit_append.record_type = 'patient'
         AND audit_append.record IS DISTINCT FROM coalesce(audit_append.patient, audit_append.record)) THEN
    RAISE EXCEPTION 'a practice or a patient is named as itself' USING ERRCODE = 'check_violation';
  END IF;
  -- The further values: under the names the action lists. What a value may be is the
  -- check of the column.
  IF audit_append.detail IS NOT NULL AND (
       jsonb_typeof(audit_append.detail) IS DISTINCT FROM 'object'
       OR EXISTS (SELECT FROM jsonb_object_keys(audit_append.detail) AS given (key)
                   WHERE given.key <> ALL (append.listed.detail_keys))) THEN
    RAISE EXCEPTION 'the further values are not those of the action'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The further records: a list, each with its type and key and nothing unnamed.
  IF audit_append.records IS NOT NULL AND (
       jsonb_typeof(audit_append.records) IS DISTINCT FROM 'array'
       OR jsonb_array_length(audit_append.records)
            > CASE WHEN append.listed.class = 'export' THEN 10000 ELSE 100 END
       OR EXISTS (
            SELECT FROM jsonb_array_elements(audit_append.records) AS given (one)
             WHERE jsonb_typeof(given.one) IS DISTINCT FROM 'object'
                OR NOT given.one ?& ARRAY['type', 'id']
                OR EXISTS (SELECT FROM jsonb_each(given.one) AS field
                            WHERE field.key <> ALL (ARRAY['type', 'id', 'patient', 'practice'])
                               OR jsonb_typeof(field.value) <> 'string'
                               OR (field.key <> 'type'
                                   AND (field.value #>> '{}') !~ append.uuid_text)))) THEN
    RAISE EXCEPTION 'the further records are not a list of records'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Every subject of the call gets its identifier here, each once and in one order. Two
  -- calls that name the same new subjects then wait for each other in a line, never in a
  -- ring, whatever the order of their lists.
  FOR named IN
    SELECT DISTINCT ON (s.kind, s.subject) s.kind, s.subject, s.practice
      FROM (VALUES ('practice', audit_append.practice, audit_append.practice),
                   ('account', platform.scope_account(), NULL),
                   ('account', audit_append.second_person, NULL),
                   (audit_append.record_type, audit_append.record, audit_append.practice),
                   ('patient', audit_append.patient, audit_append.practice)
            UNION ALL
            SELECT field.kind, field.subject,
                   coalesce((given.one ->> 'practice')::uuid, audit_append.practice)
              FROM jsonb_array_elements(coalesce(audit_append.records, '[]')) AS given (one),
                   LATERAL (VALUES (given.one ->> 'type', (given.one ->> 'id')::uuid),
                                   ('patient', (given.one ->> 'patient')::uuid))
                           AS field (kind, subject)) AS s (kind, subject, practice)
     WHERE s.subject IS NOT NULL
     ORDER BY s.kind, s.subject, s.practice
  LOOP
    PERFORM platform.audit_identifier(append.firm, named.practice, named.kind, named.subject);
  END LOOP;

  FOR part IN
    SELECT given.position::integer AS position, given.one ->> 'type' AS kind,
           (given.one ->> 'id')::uuid AS subject, (given.one ->> 'patient')::uuid AS patient,
           (given.one ->> 'practice')::uuid AS practice
      FROM jsonb_array_elements(coalesce(audit_append.records, '[]')) WITH ORDINALITY
           AS given (one, position)
     ORDER BY given.position
  LOOP
    IF part.practice IS NOT NULL AND NOT (
         EXISTS (SELECT FROM identity.practice AS p
                  WHERE p.firm_id = append.firm AND p.id = part.practice)
         AND (platform.scope_all() OR part.practice = ANY (platform.scope_practices()))) THEN
      RAISE EXCEPTION 'the practice of a record is not one of the scope'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A record of a practice that names none is of the practice of the event.
    part_practice := part.practice;
    IF part_practice IS NULL
       AND (part.patient IS NOT NULL
            OR EXISTS (SELECT FROM audit.record_type AS t
                        WHERE t.code = part.kind AND t.of_practice)) THEN
      part_practice := audit_append.practice;
      IF part_practice IS NULL THEN
        RAISE EXCEPTION 'a record of a practice names its practice'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF (part.kind = 'practice' AND part.subject IS DISTINCT FROM part_practice)
       OR (part.kind = 'patient' AND part.subject <> part.patient) THEN
      RAISE EXCEPTION 'a practice or a patient is named as itself'
        USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO audit.event_record
           (event_id, position, firm_id, practice_id, record_type, record_identifier,
            patient_identifier)
    VALUES (append.event, part.position, append.firm, part_practice, part.kind,
            platform.audit_identifier(append.firm, part_practice, part.kind, part.subject),
            platform.audit_identifier(append.firm, part_practice, 'patient', part.patient));
    parts := parts + 1;
  END LOOP;

  INSERT INTO audit.event
         (id, firm_id, practice_id, practice_identifier, occurred_at, actor_identifier,
          actor_roles, on_behalf, action, record_type, record_identifier, patient_identifier,
          page_number,
          outcome, session_id, job_id, source_address, country, reason_code, record_version_before,
          record_version_after, content_hash, second_person_identifier, record_count,
          part_count, detail)
  VALUES (append.event, append.firm, audit_append.practice,
          platform.audit_identifier(append.firm, audit_append.practice, 'practice',
                                    audit_append.practice),
          append.moment,
          platform.audit_identifier(append.firm, NULL, 'account', platform.scope_account()),
          -- Each once, by its code. Null where there is none: the column takes no empty list.
          (SELECT array_agg(DISTINCT g.role_code COLLATE "C" ORDER BY g.role_code COLLATE "C")
             FROM identity.role_grant AS g
            WHERE g.firm_id = append.firm AND g.account_id = (SELECT platform.scope_account())
              AND g.state = 'in_force'),
          CASE WHEN platform.scope_origin() = 'agent' THEN 'agent' ELSE 'none' END,
          audit_append.action, audit_append.record_type,
          platform.audit_identifier(append.firm, audit_append.practice,
                                    audit_append.record_type, audit_append.record),
          platform.audit_identifier(append.firm, audit_append.practice, 'patient',
                                    audit_append.patient),
          audit_append.page_number, audit_append.outcome, audit_append.session,
          audit_append.job, audit_append.source_address, audit_append.country,
          audit_append.reason_code,
          audit_append.version_before, audit_append.version_after, audit_append.content_hash,
          platform.audit_identifier(append.firm, NULL, 'account', audit_append.second_person),
          audit_append.record_count, append.parts, audit_append.detail);
  INSERT INTO audit.event_unsealed (event_id, firm_id, occurred_at)
  VALUES (append.event, append.firm, append.moment);
  RETURN append.event;
END
$_$;


ALTER FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) OWNER TO rcm_owner_audit;

--
-- Name: audit_identifier(uuid, uuid, text, uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_audit
--

CREATE FUNCTION platform.audit_identifier(firm uuid, practice uuid, kind text, subject uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  found uuid;
BEGIN
  IF subject IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO audit.identity_record AS r
         (firm_id, practice_id, internal_identifier, subject_type, subject_id, state)
  VALUES (firm,
          (SELECT practice WHERE EXISTS (SELECT FROM audit.record_type AS t
                                          WHERE t.code = kind AND t.of_practice)),
          gen_random_uuid(), kind, subject, 'current')
  ON CONFLICT (firm_id, subject_type, subject_id) DO NOTHING;
  SELECT r.internal_identifier INTO STRICT found
    FROM audit.identity_record AS r
   WHERE r.firm_id = firm AND r.subject_type = kind AND r.subject_id = subject;
  RETURN found;
END
$$;


ALTER FUNCTION platform.audit_identifier(firm uuid, practice uuid, kind text, subject uuid) OWNER TO rcm_owner_audit;

--
-- Name: challenge_end(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_short
--

CREATE FUNCTION platform.challenge_end(by uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM short.challenge AS c WHERE c.spent_by = challenge_end.by;
  RETURN FOUND;
END
$$;


ALTER FUNCTION platform.challenge_end(by uuid) OWNER TO rcm_owner_short;

--
-- Name: challenge_keep(text, text, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_short
--

CREATE FUNCTION platform.challenge_keep(kind text, challenge text, pre_session text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
BEGIN
  -- IS NOT TRUE: a null is neither.
  IF (challenge_keep.challenge ~ '^[A-Za-z0-9_-]{43}$'
      AND challenge_keep.pre_session ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'a challenge and the value of its browser are 32 bytes each, in base64url'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- What is past its time goes here, and not by a job alone: whoever fills the table empties it.
  -- One that another call has at this moment is left to it.
  WITH old AS MATERIALIZED (
    SELECT c.id FROM short.challenge AS c WHERE c.expires_at <= now()
     ORDER BY c.expires_at LIMIT 100 FOR NO KEY UPDATE SKIP LOCKED
  )
  DELETE FROM short.challenge AS c USING old WHERE c.id = old.id;
  IF (SELECT count(*) FROM short.challenge AS c WHERE c.expires_at > now()) >= 10000 THEN
    RAISE EXCEPTION 'too many challenges are live' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;
  INSERT INTO short.challenge (kind, value_hash, pre_session_hash, expires_at)
  VALUES (challenge_keep.kind, sha256(convert_to(challenge_keep.challenge, 'UTF8')),
          sha256(convert_to(challenge_keep.pre_session, 'UTF8')),
          clock_timestamp() + interval '5 minutes');
END
$_$;


ALTER FUNCTION platform.challenge_keep(kind text, challenge text, pre_session text) OWNER TO rcm_owner_short;

--
-- Name: challenge_mark(text, text, text, uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_short
--

CREATE FUNCTION platform.challenge_mark(kind text, challenge text, pre_session text, by uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE short.challenge AS c SET spent_by = challenge_mark.by
   WHERE c.kind = challenge_mark.kind
     AND c.value_hash = sha256(convert_to(challenge_mark.challenge, 'UTF8'))
     AND c.pre_session_hash = sha256(convert_to(challenge_mark.pre_session, 'UTF8'))
     AND c.expires_at > now() AND c.spent_by IS NULL;
  RETURN FOUND;
END
$$;


ALTER FUNCTION platform.challenge_mark(kind text, challenge text, pre_session text, by uuid) OWNER TO rcm_owner_short;

--
-- Name: challenge_spend(text, text, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_short
--

CREATE FUNCTION platform.challenge_spend(kind text, challenge text, pre_session text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM short.challenge AS c
   WHERE c.kind = challenge_spend.kind
     AND c.value_hash = sha256(convert_to(challenge_spend.challenge, 'UTF8'))
     AND c.pre_session_hash = sha256(convert_to(challenge_spend.pre_session, 'UTF8'))
     AND c.expires_at > now() AND c.spent_by IS NULL;
  RETURN FOUND;
END
$$;


ALTER FUNCTION platform.challenge_spend(kind text, challenge text, pre_session text) OWNER TO rcm_owner_short;

--
-- Name: local_instant(text, date, time without time zone); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.local_instant(zone text, day date, at time without time zone) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  instant timestamp with time zone;
  earlier timestamp with time zone;
BEGIN
  IF (zone IN ('America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
               'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu')) IS NOT TRUE THEN
    RAISE EXCEPTION 'the time zone is not one of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- 24:00 is a value of the type, and the beginning of another day.
  IF (day BETWEEN '2000-01-01' AND '2100-12-31' AND at < '24:00') IS NOT TRUE THEN
    RAISE EXCEPTION 'not a time of a date from 2000 to 2100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- PostgreSQL gives a time that does not exist as the one a gap later, and the later instant
  -- of a time that comes twice. The clocks of the seven go back by one hour: when the instant
  -- an hour earlier reads the same, it is the first of the two.
  instant := (day + at) AT TIME ZONE zone;
  earlier := instant - interval '1 hour';
  RETURN CASE WHEN earlier AT TIME ZONE zone = day + at THEN earlier ELSE instant END;
END
$$;


ALTER FUNCTION platform.local_instant(zone text, day date, at time without time zone) OWNER TO rcm_owner_scope;

--
-- Name: scope_time_zone(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_time_zone() RETURNS text
    LANGUAGE plpgsql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  zone text;
BEGIN
  IF platform.scope_kind() IN ('staff', 'job') THEN
    SELECT f.time_zone INTO zone FROM identity.firm AS f WHERE f.id = platform.scope_firm();
  END IF;
  IF zone IS NULL THEN
    RAISE EXCEPTION 'a local date is asked under the scope of a firm that has a time zone'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN zone;
END
$$;


ALTER FUNCTION platform.scope_time_zone() OWNER TO rcm_owner_scope;

--
-- Name: firm_midnight(date); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.firm_midnight(day date) RETURNS timestamp with time zone
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN platform.local_instant(platform.scope_time_zone(), day, '00:00:00'::time without time zone);


ALTER FUNCTION platform.firm_midnight(day date) OWNER TO rcm_owner_scope;

--
-- Name: local_date(text, timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.local_date(zone text, at timestamp with time zone) RETURNS date
    LANGUAGE plpgsql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  day date;
BEGIN
  IF (zone IN ('America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix',
               'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu')) IS NOT TRUE THEN
    RAISE EXCEPTION 'the time zone is not one of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- What is before 2000 in UTC is before it in each of the seven too, and a time at the very
  -- beginning of what can be stored has no local date.
  IF at >= '2000-01-01 00:00:00+00' THEN
    day := (at AT TIME ZONE zone)::date;
  END IF;
  IF (day BETWEEN '2000-01-01' AND '2100-12-31') IS NOT TRUE THEN
    RAISE EXCEPTION 'the instant is not of a date from 2000 to 2100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN day;
END
$$;


ALTER FUNCTION platform.local_date(zone text, at timestamp with time zone) OWNER TO rcm_owner_scope;

--
-- Name: firm_today(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.firm_today() RETURNS date
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN platform.local_date(platform.scope_time_zone(), transaction_timestamp());


ALTER FUNCTION platform.firm_today() OWNER TO rcm_owner_scope;

--
-- Name: holiday_day(text, date[], date); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date) RETURNS TABLE(day date, version uuid, is_holiday boolean, item_key text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
BEGIN
  IF cardinality(holiday_day.days) > 3660 THEN
    RAISE EXCEPTION 'more than 3660 days in one call' USING ERRCODE = 'program_limit_exceeded';
  END IF;
  RETURN QUERY
    SELECT asked.day, answers.version, judged.is_holiday,
           CASE WHEN judged.is_holiday THEN holding.item_key
                WHEN NOT judged.is_holiday THEN own.item_key END
      FROM unnest(holiday_day.days) WITH ORDINALITY AS asked (day, place)
     CROSS JOIN LATERAL (
           SELECT platform.answering_version(holiday_day.list_key, asked.day,
                                             holiday_day.as_of_day) AS version) AS answers
      LEFT JOIN LATERAL (
           SELECT l.item_key
             FROM platform.holiday_list AS l
             JOIN platform.holiday_list_day AS d ON d.holiday_list = l.id
            WHERE l.operator_table_version = answers.version AND d.observed_on = asked.day
            ORDER BY l.year
            LIMIT 1) AS holding ON true
      LEFT JOIN platform.holiday_list AS own
             ON own.operator_table_version = answers.version
            AND own.year = extract(year FROM asked.day)
     CROSS JOIN LATERAL (
           SELECT CASE
                    WHEN holding.item_key IS NOT NULL THEN true
                    WHEN own.item_key IS NULL THEN NULL
                    WHEN extract(month FROM asked.day) = 12 AND extract(day FROM asked.day) = 31
                         AND NOT EXISTS (SELECT FROM platform.holiday_list AS l
                                          WHERE l.operator_table_version = answers.version
                                            AND l.year = extract(year FROM asked.day) + 1) THEN NULL
                    ELSE false
                  END AS is_holiday) AS judged
     ORDER BY asked.place;
END
$$;


ALTER FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date) OWNER TO rcm_owner_scope;

--
-- Name: holiday_row_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.holiday_row_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  version_of uuid;
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'a row of a version is never changed or removed: load a higher version'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_TABLE_NAME = 'holiday_list' THEN
      version_of := NEW.operator_table_version;
    ELSE
      SELECT l.operator_table_version INTO version_of
        FROM platform.holiday_list AS l WHERE l.id = NEW.holiday_list;
    END IF;
    -- Shared, so that a release waits for this row or this row for the release.
    PERFORM FROM platform.operator_table_version AS v
      WHERE v.id = version_of AND v.operator_table = 'holiday_list' AND v.state = 'draft'
        FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a row is added under a draft of the holidays only'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.holiday_row_kept() OWNER TO rcm_owner_tables;

--
-- Name: invitation_again(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.invitation_again(invitation uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_again.invitation IS NULL THEN
    RAISE EXCEPTION 'the invitation is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  UPDATE identity.invitation AS i
     SET state = 'sent_again', token_hash = NULL, code_hash = NULL, attempts = 0,
         expires_at = clock_timestamp() + interval '72 hours', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_again.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;


ALTER FUNCTION platform.invitation_again(invitation uuid) OWNER TO rcm_owner_access;

--
-- Name: invitation_change_checked(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.invitation_change_checked() RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('user.invite', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'people are invited by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;


ALTER FUNCTION platform.invitation_change_checked() OWNER TO rcm_owner_access;

--
-- Name: invitation_make(text, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.invitation_make(email_address text, role text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  expired uuid;
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_make.email_address IS NULL THEN
    RAISE EXCEPTION 'the address is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Two at once would each count without the other: the one waits here for the other (place 1 of
  -- record 055).
  PERFORM FROM identity.firm AS f WHERE f.id = (SELECT platform.scope_firm()) FOR NO KEY UPDATE;
  IF invitation_make.role IS NOT NULL AND NOT EXISTS (
    SELECT FROM identity.role AS r
      JOIN identity.role_key AS k ON k.code = r.code
     WHERE r.code = invitation_make.role AND r.state = 'in_force' AND k.side = 'firm'
  ) THEN
    RETURN NULL;
  END IF;
  -- The one of the address whose time has passed is no more in the way.
  UPDATE identity.invitation AS i
     SET state = 'expired', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.email_address = invitation_make.email_address
     AND i.state IN ('pending', 'sent_again') AND i.expires_at <= clock_timestamp()
  RETURNING i.id INTO expired;
  IF EXISTS (
    SELECT FROM identity.invitation AS i
     WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.email_address = invitation_make.email_address
       AND i.state IN ('pending', 'sent_again')
  ) THEN
    RAISE EXCEPTION 'invitation_open' USING ERRCODE = 'unique_violation', CONSTRAINT = 'invitation_open';
  END IF;
  -- A hundred in a day of the firm, whatever became of them (ST-P1-020).
  IF (
    SELECT count(*) FROM identity.invitation AS i
     WHERE i.firm_id = (SELECT platform.scope_firm())
       AND i.invited_at >= (SELECT platform.firm_midnight(platform.firm_today()))
       AND i.invited_at < (SELECT platform.firm_midnight(platform.firm_today() + 1))
  ) >= 100 THEN
    RAISE EXCEPTION 'limit' USING ERRCODE = 'check_violation', CONSTRAINT = 'limit';
  END IF;
  IF expired IS NOT NULL THEN
    PERFORM platform.audit_append('invitation.expired', 'done', record_type => 'invitation',
      record => expired, detail => jsonb_build_object('by', 'making'), session => platform.scope_session());
  END IF;
  INSERT INTO identity.invitation AS i
    (firm_id, email_address, account_kind, role_code, role_side, invited_by, expires_at, state)
  VALUES (platform.scope_firm(), invitation_make.email_address, 'firm_user', invitation_make.role,
          CASE WHEN invitation_make.role IS NOT NULL THEN 'firm' END, platform.scope_account(),
          transaction_timestamp() + interval '72 hours', 'pending')
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;


ALTER FUNCTION platform.invitation_make(email_address text, role text) OWNER TO rcm_owner_access;

--
-- Name: invitation_revoke(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.invitation_revoke(invitation uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  invited uuid;
BEGIN
  PERFORM platform.invitation_change_checked();
  IF invitation_revoke.invitation IS NULL THEN
    RAISE EXCEPTION 'the invitation is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  UPDATE identity.invitation AS i
     SET state = 'revoked', version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_revoke.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;


ALTER FUNCTION platform.invitation_revoke(invitation uuid) OWNER TO rcm_owner_access;

--
-- Name: invitation_sending(uuid, bytea, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.invitation_sending(invitation uuid, token_hash bytea, code_hash text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  invited uuid;
BEGIN
  IF invitation_sending.invitation IS NULL OR invitation_sending.token_hash IS NULL
     OR invitation_sending.code_hash IS NULL THEN
    RAISE EXCEPTION 'the invitation and both hashes are named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- A token is made for one attempt: one that was seen before is of no chance.
  IF platform.invitation_token_known(invitation_sending.token_hash) THEN
    RAISE EXCEPTION 'invitation_token' USING ERRCODE = 'unique_violation', CONSTRAINT = 'invitation_token';
  END IF;
  UPDATE identity.invitation AS i
     SET token_hash = invitation_sending.token_hash, code_hash = invitation_sending.code_hash,
         attempts = 0, version = i.version + 1
   WHERE i.firm_id = (SELECT platform.scope_firm()) AND i.id = invitation_sending.invitation
     AND i.state IN ('pending', 'sent_again') AND i.expires_at > clock_timestamp()
  RETURNING i.id INTO invited;
  RETURN invited;
END
$$;


ALTER FUNCTION platform.invitation_sending(invitation uuid, token_hash bytea, code_hash text) OWNER TO rcm_owner_access;

--
-- Name: invitation; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.invitation (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    email_address text NOT NULL,
    account_kind text NOT NULL,
    role_code text,
    role_side text,
    invited_by uuid NOT NULL,
    invited_at timestamp with time zone DEFAULT now() NOT NULL,
    token_hash bytea,
    code_hash text,
    attempts smallint DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    state text NOT NULL,
    account_id uuid,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT invitation_accepted CHECK (((account_id IS NOT NULL) = (state = 'accepted'::text))),
    CONSTRAINT invitation_account_kind CHECK ((account_kind = ANY (ARRAY['firm_user'::text, 'client_user'::text]))),
    CONSTRAINT invitation_attempts CHECK (((attempts >= 0) AND (attempts <= 5))),
    CONSTRAINT invitation_code_hash CHECK ((((code_hash IS NULL) = (token_hash IS NULL)) AND ((length(code_hash) >= 1) AND (length(code_hash) <= 200)))),
    CONSTRAINT invitation_email_address CHECK (((length(email_address) <= 254) AND ((email_address COLLATE "C") ~ '^(?=.{1,64}@)[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?![0-9]+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'::text))),
    CONSTRAINT invitation_role_side CHECK (((role_side = ANY (ARRAY['firm'::text, 'client'::text])) AND ((role_side = 'firm'::text) = (account_kind = 'firm_user'::text)))),
    CONSTRAINT invitation_role_whole CHECK (((role_code IS NULL) = (role_side IS NULL))),
    CONSTRAINT invitation_state CHECK ((state = ANY (ARRAY['pending'::text, 'sent_again'::text, 'accepted'::text, 'revoked'::text, 'expired'::text]))),
    CONSTRAINT invitation_token_hash CHECK ((octet_length(token_hash) = 32)),
    CONSTRAINT invitation_version CHECK ((version > 0))
);

ALTER TABLE ONLY identity.invitation FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.invitation OWNER TO rcm_owner_tables;

--
-- Name: invitation_token_known(bytea); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.invitation_token_known(token_hash bytea) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT FROM identity.invitation i WHERE (i.token_hash = invitation_token_known.token_hash)));


ALTER FUNCTION platform.invitation_token_known(token_hash bytea) OWNER TO rcm_owner_scope;

--
-- Name: job_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.job_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  written constant text[] := '{practice_count,practices_resolved,step,progress,state,end_cause,finished_at}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'a finished job never changes again' USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a job keeps its firm, its starter, its purpose and its practices: open a new job' USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state = 'running' AND NEW.state = 'queued' THEN
      RAISE EXCEPTION 'a job that runs is not queued again' USING ERRCODE = 'restrict_violation';
    ELSIF (NEW.practice_count, NEW.practices_resolved) <> (OLD.practice_count, OLD.practices_resolved)
          AND (OLD.practices_resolved OR NOT NEW.practices_resolved) THEN
      RAISE EXCEPTION 'the practices of a job become known once, with their number'
        USING ERRCODE = 'restrict_violation';
    ELSIF NEW.practices_resolved AND NOT OLD.practices_resolved
          AND NEW.practice_count <> (SELECT count(*) FROM identity.job_practice AS p
                                      WHERE p.firm_id = OLD.firm_id AND p.job_id = OLD.id) THEN
      RAISE EXCEPTION 'the number of practices is not that of the rows'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.job_kept() OWNER TO rcm_owner_tables;

--
-- Name: job_opened(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.job_opened() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF NEW.practices_resolved OR NEW.practice_count <> 0 OR NEW.state <> 'queued' THEN
      RAISE EXCEPTION 'a job begins queued, with practices that are not known yet'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.job_opened() OWNER TO rcm_owner_tables;

--
-- Name: job_practice_added(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.job_practice_added() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  job_of record;
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    SELECT j.practices_resolved, j.state INTO job_of
      FROM identity.job AS j
     WHERE j.firm_id = NEW.firm_id AND j.id = NEW.job_id
       FOR SHARE;
    IF job_of.practices_resolved OR job_of.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'the practices of this job are known, or it has ended: open a new job'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.job_practice_added() OWNER TO rcm_owner_tables;

--
-- Name: job_practice_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.job_practice_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'a practice of a job is never exchanged: open a new job'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.job_practice_kept() OWNER TO rcm_owner_tables;

--
-- Name: notice_open_of_self(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_notice
--

CREATE FUNCTION platform.notice_open_of_self(delivery uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
BEGIN
  PERFORM platform.notice_scope_checked();
  UPDATE notice.delivery AS d
     SET state = 'opened', opened_at = clock_timestamp(), version = d.version + 1
   WHERE d.id = notice_open_of_self.delivery AND d.firm_id = firm AND d.account_id = reader
     AND d.channel = 'in_app' AND d.state = 'listed';
  RETURN (
    SELECT d.id FROM notice.delivery AS d
     WHERE d.id = notice_open_of_self.delivery AND d.firm_id = firm AND d.account_id = reader
       AND d.channel = 'in_app');
END
$$;


ALTER FUNCTION platform.notice_open_of_self(delivery uuid) OWNER TO rcm_owner_notice;

--
-- Name: notice_raise(text, uuid, text, uuid, integer, date, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_notice
--

CREATE FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  scope constant text := platform.scope_kind();
  -- Nobody in the step of a job: who started it did not do what the step finds.
  actor constant uuid := CASE WHEN scope = 'staff' THEN platform.scope_account() END;
  rules smallint[];
  recipients text[];
  raised uuid;
BEGIN
  IF (scope = 'job' OR (scope = 'staff' AND platform.scope_origin() = 'person')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a notice is raised by a person of the staff or by a job'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Read once: a release that ends beside this changes nothing of it halfway.
  SELECT array_agg(r.rule_no), array_agg(r.recipient) INTO rules, recipients
    FROM notice.kind_recipient AS r
   WHERE r.kind_code = notice_raise.kind AND r.state = 'in_force';
  -- Neither of the two is something that its caller could put right: each is a defect.
  IF rules IS NULL THEN
    RAISE EXCEPTION 'the kind of notice is not ready'
      USING ERRCODE = 'object_not_in_prerequisite_state', CONSTRAINT = 'notice_not_ready';
  END IF;
  IF 'user' = ANY (recipients) AND notice_raise.subject_type IS DISTINCT FROM 'account' THEN
    RAISE EXCEPTION 'the kind of notice tells the user that it is about'
      USING ERRCODE = 'data_exception', CONSTRAINT = 'notice_user';
  END IF;

  INSERT INTO notice.notification AS n
    (firm_id, practice_id, kind_code, subject_type, subject_id, event_count, event_date, source_key)
  VALUES (firm, notice_raise.practice, notice_raise.kind, notice_raise.subject_type, notice_raise.subject_id,
          notice_raise.event_count, notice_raise.event_date, notice_raise.source_key)
  ON CONFLICT ON CONSTRAINT notification_once DO NOTHING
  RETURNING n.id INTO raised;
  IF raised IS NULL THEN
    SELECT n.id INTO raised FROM notice.notification AS n
     WHERE n.firm_id = firm AND n.kind_code = notice_raise.kind AND n.source_key = notice_raise.source_key;
    RETURN raised;
  END IF;

  -- One statement, so that who holds a role is of one moment. A suspension keeps nobody from a
  -- notice (FR-P5-022).
  INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no)
  SELECT firm, raised, a.id, min(named.rule_no)
    FROM (SELECT r.rule_no, notice_raise.subject_id AS account_id, false AS by_role
            FROM unnest(rules, recipients) AS r (rule_no, recipient)
           WHERE r.recipient = 'user'
          UNION ALL
          SELECT r.rule_no, g.account_id, true
            FROM unnest(rules, recipients) AS r (rule_no, recipient)
            JOIN identity.role_grant AS g
              ON g.role_code = CASE r.recipient
                   WHEN 'firm_administrators' THEN 'firm_administrator'
                   WHEN 'other_firm_administrators' THEN 'firm_administrator'
                   WHEN 'compliance_reviewers' THEN 'compliance_reviewer' END
           WHERE g.firm_id = firm AND g.state = 'in_force'
             AND (r.recipient <> 'other_firm_administrators' OR g.account_id IS DISTINCT FROM actor)
         ) AS named
    JOIN identity.account AS a ON a.id = named.account_id
   WHERE a.firm_id = firm AND a.state <> 'deactivated' AND (a.kind = 'firm_user' OR NOT named.by_role)
   GROUP BY a.id;
  RETURN raised;
END
$$;


ALTER FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) OWNER TO rcm_owner_notice;

--
-- Name: notice_scope_checked(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_notice
--

CREATE FUNCTION platform.notice_scope_checked() RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person') IS NOT TRUE THEN
    RAISE EXCEPTION 'notices are read and opened by a person of the staff'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;


ALTER FUNCTION platform.notice_scope_checked() OWNER TO rcm_owner_notice;

--
-- Name: notices_of_self(uuid, integer); Type: FUNCTION; Schema: platform; Owner: rcm_owner_notice
--

CREATE FUNCTION platform.notices_of_self(before uuid, page integer) RETURNS TABLE(id uuid, kind_code text, event_count integer, event_date date, raised_at timestamp with time zone, opened_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
-- The names of what is returned are names of columns too: a name without its owner is the column's.
#variable_conflict use_column
<<listing>>
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
  every_practice constant boolean := platform.scope_all();
  practices constant uuid[] := platform.scope_practices();
  -- Where the page before ended.
  last_at timestamp with time zone := 'infinity';
  last_id uuid;
BEGIN
  PERFORM platform.notice_scope_checked();
  IF (notices_of_self.page BETWEEN 1 AND 50) IS NOT TRUE THEN
    RAISE EXCEPTION 'a page has 1 to 50 notices' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF notices_of_self.before IS NOT NULL THEN
    SELECT d.queued_at, d.id INTO last_at, last_id
      FROM notice.delivery AS d
     WHERE d.id = notices_of_self.before AND d.firm_id = listing.firm AND d.account_id = listing.reader
       AND d.channel = 'in_app';
    -- One of somebody else, one of another firm and none are one answer.
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a page goes on from a notice of the reader'
        USING ERRCODE = 'invalid_parameter_value', CONSTRAINT = 'notice_before';
    END IF;
  END IF;
  RETURN QUERY
    SELECT d.id, n.kind_code, n.event_count, n.event_date, n.raised_at, d.opened_at
      FROM notice.delivery AS d
      JOIN notice.notification AS n ON n.firm_id = d.firm_id AND n.id = d.notification_id
     WHERE d.firm_id = listing.firm AND d.account_id = listing.reader AND d.channel = 'in_app'
       AND d.queued_at > statement_timestamp() - interval '90 days'
       AND (d.queued_at, d.id) < (listing.last_at, listing.last_id)
       AND (n.practice_id IS NULL OR listing.every_practice OR n.practice_id = ANY (listing.practices))
     ORDER BY d.queued_at DESC, d.id DESC
     LIMIT notices_of_self.page;
END
$$;


ALTER FUNCTION platform.notices_of_self(before uuid, page integer) OWNER TO rcm_owner_notice;

--
-- Name: notices_unopened_of_self(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_notice
--

CREATE FUNCTION platform.notices_unopened_of_self() RETURNS integer
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
  every_practice constant boolean := platform.scope_all();
  practices constant uuid[] := platform.scope_practices();
BEGIN
  PERFORM platform.notice_scope_checked();
  RETURN (
    SELECT count(*)
      FROM notice.delivery AS d
      JOIN notice.notification AS n ON n.firm_id = d.firm_id AND n.id = d.notification_id
     WHERE d.firm_id = firm AND d.account_id = reader AND d.channel = 'in_app' AND d.state = 'listed'
       AND d.queued_at > statement_timestamp() - interval '90 days'
       AND (n.practice_id IS NULL OR every_practice OR n.practice_id = ANY (practices)));
END
$$;


ALTER FUNCTION platform.notices_unopened_of_self() OWNER TO rcm_owner_notice;

--
-- Name: operator_table_release(text, integer, uuid, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.operator_table_release(table_code text, version_number integer, second_person uuid, seen_sha256 text) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  found_version record;
BEGIN
  SELECT v.id, v.state, v.prepared_by INTO found_version
    FROM platform.operator_table_version AS v
   WHERE v.operator_table = table_code AND v.version = version_number
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  ELSIF found_version.state <> 'draft' THEN
    RETURN 'not_draft';
  ELSIF second_person IS NULL OR second_person = found_version.prepared_by THEN
    RETURN 'same_person';
  ELSIF NOT EXISTS (SELECT FROM platform.holiday_list AS l
                     WHERE l.operator_table_version = found_version.id)
        OR EXISTS (SELECT FROM platform.holiday_list AS l
                    WHERE l.operator_table_version = found_version.id
                      AND NOT EXISTS (SELECT FROM platform.holiday_list_day AS d
                                       WHERE d.holiday_list = l.id)) THEN
    RETURN 'empty';
  ELSIF seen_sha256 IS DISTINCT FROM platform.operator_table_version_hash(found_version.id) THEN
    RETURN 'other_content';
  END IF;
  UPDATE platform.operator_table_version AS v
     SET state = 'released', released_by = second_person, released_at = clock_timestamp()
   WHERE v.id = found_version.id;
  RETURN 'released';
END
$$;


ALTER FUNCTION platform.operator_table_release(table_code text, version_number integer, second_person uuid, seen_sha256 text) OWNER TO rcm_owner_tables;

--
-- Name: holiday_list; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.holiday_list (
    id uuid DEFAULT uuidv7() NOT NULL,
    operator_table_version uuid NOT NULL,
    item_key text NOT NULL,
    year integer NOT NULL,
    CONSTRAINT holiday_list_item_key CHECK ((item_key ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'::text)),
    CONSTRAINT holiday_list_year CHECK (((year >= 2000) AND (year <= 2100)))
);


ALTER TABLE platform.holiday_list OWNER TO rcm_owner_tables;

--
-- Name: holiday_list_day; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.holiday_list_day (
    holiday_list uuid NOT NULL,
    observed_on date NOT NULL,
    CONSTRAINT holiday_list_day_observed CHECK (isfinite(observed_on))
);


ALTER TABLE platform.holiday_list_day OWNER TO rcm_owner_tables;

--
-- Name: operator_table_version_hash(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.operator_table_version_hash(version uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (SELECT encode(sha256(convert_to(((((((((((((((((((((((((('operator table version 1'::text || chr(10)) || 'table '::text) || v.operator_table) || chr(10)) || 'version '::text) || v.version) || chr(10)) || 'owner '::text) || v.owner) || chr(10)) || 'source '::text) || octet_length(convert_to(v.source, 'UTF8'::name))) || ':'::text) || v.source) || chr(10)) || 'applies_from '::text) || to_char((v.applies_from)::timestamp without time zone, 'YYYY-MM-DD'::text)) || chr(10)) || 'covers_from '::text) || COALESCE(to_char((v.covers_from)::timestamp without time zone, 'YYYY-MM-DD'::text), '-'::text)) || chr(10)) || 'covers_to '::text) || COALESCE(to_char((v.covers_to)::timestamp without time zone, 'YYYY-MM-DD'::text), '-'::text)) || chr(10)) || COALESCE((SELECT string_agg(((((('list '::text || l.year) || ' '::text) || l.item_key) || chr(10)) || COALESCE((SELECT string_agg((('day '::text || to_char((d.observed_on)::timestamp without time zone, 'YYYY-MM-DD'::text)) || chr(10)), ''::text ORDER BY d.observed_on) AS string_agg FROM platform.holiday_list_day d WHERE (d.holiday_list = l.id)), ''::text)), ''::text ORDER BY l.year) AS string_agg FROM platform.holiday_list l WHERE (l.operator_table_version = v.id)), ''::text)), 'UTF8'::name)), 'hex'::text) AS encode FROM platform.operator_table_version v WHERE (v.id = operator_table_version_hash.version));


ALTER FUNCTION platform.operator_table_version_hash(version uuid) OWNER TO rcm_owner_tables;

--
-- Name: operator_table_version_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.operator_table_version_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- What a release writes. Every other column stays, those of a later release of the
  -- product among them.
  written constant text[] := '{state,released_by,released_at}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'draft' THEN
        RAISE EXCEPTION 'a version begins as a draft' USING ERRCODE = 'restrict_violation';
      END IF;
      RETURN NEW;
    ELSIF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'a version is never removed: load a higher one'
        USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state <> 'draft' OR NEW.state <> 'released'
          OR to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a version is released and otherwise never changed: load a higher one'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.released_at := clock_timestamp();
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.operator_table_version_kept() OWNER TO rcm_owner_tables;

--
-- Name: passkey_hold(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.passkey_hold(passkey uuid) RETURNS TABLE(account_id uuid, public_key bytea, signature_count bigint, backup_eligible boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY SELECT p.account_id, p.public_key, p.signature_count, p.backup_eligible
    FROM identity.passkey AS p
   WHERE p.id = passkey_hold.passkey AND p.firm_id = (SELECT platform.scope_firm())
     FOR NO KEY UPDATE;
END
$$;


ALTER FUNCTION platform.passkey_hold(passkey uuid) OWNER TO rcm_owner_session;

--
-- Name: platform_job_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.platform_job_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- The generated column is not computed yet in the new row; it follows the firm.
  written constant text[] := '{step,state,finished_at,concerns}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'a finished job never changes again' USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a platform job keeps its purpose, its key and its firm: open a new one' USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state = 'running' AND NEW.state = 'queued' THEN
      RAISE EXCEPTION 'a job that runs is not queued again' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.platform_job_kept() OWNER TO rcm_owner_tables;

--
-- Name: practice_assign(uuid, uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant boolean := platform.assignee_held(practice_assign.account);
BEGIN
  changed := false;
  IF practice_assign.practice IS NULL THEN
    RAISE EXCEPTION 'the practice is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF NOT held OR NOT EXISTS (
    SELECT FROM identity.practice AS p
     WHERE p.id = practice_assign.practice AND p.firm_id = (SELECT platform.scope_firm())
  ) THEN
    RETURN;
  END IF;
  INSERT INTO identity.practice_assignment AS a
    (firm_id, account_id, all_practices, practice_id, state, given_by, given_at)
  VALUES (platform.scope_firm(), practice_assign.account, false, practice_assign.practice, 'in_force',
          platform.scope_account(), clock_timestamp())
  ON CONFLICT (firm_id, account_id, practice_id) WHERE state = 'in_force' AND NOT all_practices DO NOTHING
  RETURNING a.id INTO assignment;
  changed := FOUND;
  IF NOT changed THEN
    SELECT a.id INTO assignment
      FROM identity.practice_assignment AS a
     WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practice_assign.account
       AND a.practice_id = practice_assign.practice AND a.state = 'in_force' AND NOT a.all_practices;
  END IF;
END
$$;


ALTER FUNCTION platform.practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: practice_unassign(uuid, uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held constant boolean := platform.assignee_held(practice_unassign.account);
BEGIN
  changed := false;
  IF practice_unassign.practice IS NULL THEN
    RAISE EXCEPTION 'the practice is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF NOT held THEN
    RETURN;
  END IF;
  UPDATE identity.practice_assignment AS a
     SET state = 'ended', ended_at = clock_timestamp(), version = a.version + 1
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practice_unassign.account
     AND a.practice_id = practice_unassign.practice AND a.state = 'in_force' AND NOT a.all_practices
  RETURNING a.id INTO assignment;
  changed := FOUND;
END
$$;


ALTER FUNCTION platform.practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: practices_assign_all(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  changed := false;
  IF NOT platform.assignee_held(practices_assign_all.account) THEN
    RETURN;
  END IF;
  INSERT INTO identity.practice_assignment AS a
    (firm_id, account_id, all_practices, state, given_by, given_at)
  VALUES (platform.scope_firm(), practices_assign_all.account, true, 'in_force',
          platform.scope_account(), clock_timestamp())
  ON CONFLICT (firm_id, account_id) WHERE state = 'in_force' AND all_practices DO NOTHING
  RETURNING a.id INTO assignment;
  changed := FOUND;
  IF NOT changed THEN
    SELECT a.id INTO assignment
      FROM identity.practice_assignment AS a
     WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practices_assign_all.account
       AND a.state = 'in_force' AND a.all_practices;
  END IF;
END
$$;


ALTER FUNCTION platform.practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: practices_unassign_all(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  changed := false;
  IF NOT platform.assignee_held(practices_unassign_all.account) THEN
    RETURN;
  END IF;
  UPDATE identity.practice_assignment AS a
     SET state = 'ended', ended_at = clock_timestamp(), version = a.version + 1
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.account_id = practices_unassign_all.account
     AND a.state = 'in_force' AND a.all_practices
  RETURNING a.id INTO assignment;
  changed := FOUND;
END
$$;


ALTER FUNCTION platform.practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: role_change_checked(uuid, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.role_change_checked(account uuid, role text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person'
      AND platform.scope_reaches('user.role.assign', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'roles are given by a person of the staff who may for the whole firm'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF role_change_checked.account IS NULL OR role_change_checked.role IS NULL THEN
    RAISE EXCEPTION 'the user and the role are named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- Nobody changes their own (FR-P2-085).
  IF (role_change_checked.account <> platform.scope_account()) IS NOT TRUE THEN
    RAISE EXCEPTION 'own_rights' USING ERRCODE = 'check_violation', CONSTRAINT = 'own_rights';
  END IF;
END
$$;


ALTER FUNCTION platform.role_change_checked(account uuid, role text) OWNER TO rcm_owner_access;

--
-- Name: role_end(uuid, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  is_administrator constant boolean := role_end.role = 'firm_administrator';
  firm_state text;
BEGIN
  changed := false;
  PERFORM platform.role_change_checked(role_end.account, role_end.role);
  -- Two at once would each count the other: the one waits here for the other.
  IF is_administrator THEN
    SELECT f.state INTO firm_state
      FROM identity.firm AS f
     WHERE f.id = (SELECT platform.scope_firm())
       FOR NO KEY UPDATE;
  END IF;
  IF NOT platform.role_holder_held(role_end.account) THEN
    RETURN;
  END IF;
  UPDATE identity.role_grant AS g
     SET state = 'ended', ended_at = clock_timestamp(), version = g.version + 1
   WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.account_id = role_end.account
     AND g.role_code = role_end.role AND g.state = 'in_force'
  RETURNING g.id INTO role_grant;
  changed := FOUND;
  -- A firm out of its set-up keeps two who are active (FR-P1-032).
  IF changed AND is_administrator AND firm_state IS DISTINCT FROM 'setup' AND (
    SELECT count(*)
      FROM identity.role_grant AS g
      JOIN identity.account AS a ON a.firm_id = g.firm_id AND a.id = g.account_id
     WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.role_code = role_end.role
       AND g.state = 'in_force' AND a.state = 'active'
  ) < 2 THEN
    RAISE EXCEPTION 'last_administrators'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'last_administrators';
  END IF;
END
$$;


ALTER FUNCTION platform.role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: role_give(uuid, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean) RETURNS record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  its_release text;
  is_of_two boolean;
BEGIN
  changed := false;
  PERFORM platform.role_change_checked(role_give.account, role_give.role);
  IF NOT platform.role_holder_held(role_give.account) THEN
    RETURN;
  END IF;
  -- The version in force and what it holds, in one look: what the grant rests on is what was asked.
  -- Two people give a role by its name, by a cell of it, or by a permission in force that it holds.
  SELECT r.release,
         r.code = 'firm_administrator'
           OR EXISTS (SELECT FROM identity.role_permission AS rp WHERE rp.role_id = r.id AND rp.second_person)
           OR EXISTS (SELECT FROM identity.role_permission AS rp
                        JOIN identity.permission AS p ON p.id = rp.permission_id
                       WHERE rp.role_id = r.id AND p.state = 'in_force' AND p.second_person)
    INTO its_release, is_of_two
    FROM identity.role AS r
    JOIN identity.role_key AS k ON k.code = r.code
   WHERE r.code = role_give.role AND r.state = 'in_force' AND k.side = 'firm';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- One person alone gives none of these (FR-P2-128).
  IF is_of_two THEN
    RAISE EXCEPTION 'second_person' USING ERRCODE = 'check_violation', CONSTRAINT = 'second_person';
  END IF;
  INSERT INTO identity.role_grant AS g
    (firm_id, account_id, account_kind, role_code, role_side, state, given_by, catalogue_release, given_at)
  VALUES (platform.scope_firm(), role_give.account, 'firm_user', role_give.role, 'firm', 'in_force',
          platform.scope_account(), its_release, clock_timestamp())
  ON CONFLICT (firm_id, account_id, role_code) WHERE state = 'in_force' DO NOTHING
  RETURNING g.id INTO role_grant;
  changed := FOUND;
  IF NOT changed THEN
    SELECT g.id INTO role_grant
      FROM identity.role_grant AS g
     WHERE g.firm_id = (SELECT platform.scope_firm()) AND g.account_id = role_give.account
       AND g.role_code = role_give.role AND g.state = 'in_force';
  END IF;
END
$$;


ALTER FUNCTION platform.role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean) OWNER TO rcm_owner_access;

--
-- Name: role_holder_held(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.role_holder_held(account uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- A state that was changed while this waited is the one that counts.
  PERFORM FROM identity.account AS a
    WHERE a.id = role_holder_held.account AND a.firm_id = (SELECT platform.scope_firm())
      AND a.kind = 'firm_user' AND a.state <> 'deactivated'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;


ALTER FUNCTION platform.role_holder_held(account uuid) OWNER TO rcm_owner_access;

--
-- Name: scope_account(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_account() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN NULLIF((encode(SUBSTRING(platform.scope_checked() FROM 23 FOR 16), 'hex'::text))::uuid, '00000000-0000-0000-0000-000000000000'::uuid);


ALTER FUNCTION platform.scope_account() OWNER TO rcm_owner_scope;

--
-- Name: scope_begin(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_begin(token text, OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text, OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[], OUT permissions text[], OUT marks text[], OUT abroad_firm boolean, OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone) RETURNS SETOF record
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
-- The names of what is returned are names of columns too. A name without its owner is
-- the column's; the token and the clock are therefore always written with theirs, so
-- that a column of a later table cannot take their place.
#variable_conflict use_column
<<opener>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- The rows are read as they are now. A transaction of another level reads them as
  -- they were at its first statement: a user who was removed since would still open.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- IS NOT TRUE: a null token is no token.
  IF (scope_begin.token ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RETURN;
  END IF;

  -- One statement, so that every row is of one moment.
  SELECT s.id, a.id, f.id, f.state, f.restricted_administration,
         EXISTS (SELECT FROM identity.practice_assignment p
                  WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                    AND p.state = 'in_force' AND p.all_practices),
         coalesce((SELECT array_agg(p.practice_id ORDER BY p.practice_id)
                     FROM identity.practice_assignment p
                    WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                      AND p.state = 'in_force' AND NOT p.all_practices), '{}'),
         held.names, held.marks,
         EXISTS (SELECT FROM identity.location_setting l
                  WHERE l.firm_id = f.id AND l.level = 'firm' AND l.matter = 'viewing'
                    AND l.state = 'in_force' AND l.allowed),
         coalesce((SELECT array_agg(l.practice_id ORDER BY l.practice_id)
                     FROM identity.location_setting l
                    WHERE l.firm_id = f.id AND l.level = 'practice' AND l.matter = 'viewing'
                      AND l.state = 'in_force' AND l.allowed), '{}'),
         s.last_authenticated_at
    INTO session_id, account_id, firm_id, firm_state, restricted_administration,
         every_practice, practices, permissions, marks, abroad_firm, abroad_practices,
         last_authenticated_at
    FROM identity.session s
    JOIN identity.account a ON a.firm_id = s.firm_id AND a.id = s.account_id
    JOIN identity.firm f ON f.id = s.firm_id
   CROSS JOIN LATERAL (
     SELECT coalesce(array_agg(pair.name ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS names,
            coalesce(array_agg(pair.scope_mark ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS marks
       FROM (SELECT DISTINCT p.name, rp.scope_mark
               FROM identity.role_grant g
               JOIN identity.role r ON r.code = g.role_code AND r.state = 'in_force'
               JOIN identity.role_permission rp ON rp.role_id = r.id
               JOIN identity.permission p ON p.id = rp.permission_id AND p.state = 'in_force'
              -- A firm user holds roles of the firm's side only: the table refuses another.
              WHERE g.firm_id = a.firm_id AND g.account_id = a.id AND g.state = 'in_force') pair
   ) held
   WHERE s.identifier_hash = sha256(convert_to(scope_begin.token, 'UTF8'))
     AND s.state = 'active'
     AND platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, opener.moment) IS NULL
     -- A time that has not come yet would stretch both limits. The minute is for a clock
     -- that was set back.
     AND s.last_activity_at < opener.moment + interval '1 minute'
     -- One token is one session. The key of the table lets two firms hold one hash; a
     -- token that fits two rows, whatever their state, opens neither.
     AND (SELECT count(*) FROM identity.session twin
           WHERE twin.identifier_hash = s.identifier_hash) = 1
     AND a.kind = 'firm_user' AND a.state = 'active'
     AND f.state <> 'closed';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF every_practice THEN
    practices := '{}';
  END IF;

  -- The writer signs each permission once, and beside it which of its marks it came with.
  PERFORM platform.scope_write(firm_id, account_id, 'staff', 'person', every_practice,
    practices, permissions, marks, session_id, '');
  RETURN NEXT;
END
$_$;


ALTER FUNCTION platform.scope_begin(token text, OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text, OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[], OUT permissions text[], OUT marks text[], OUT abroad_firm boolean, OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone) OWNER TO rcm_owner_scope;

--
-- Name: scope_begin_platform_step(uuid, bytea); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_begin_platform_step(step uuid, token bytea) RETURNS TABLE(answer text, step_id uuid, job_id uuid, kind text, subject_kind text, subject_id uuid, purpose text, firm_id uuid, firm_state text, restricted_administration boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
-- A name without its owner is the column's, so what is handed over and what is kept here are
-- written with theirs.
#variable_conflict use_column
<<opener>>
DECLARE
  hash constant bytea := sha256(scope_begin_platform_step.token);
  envelope record;
  found_now record;
  found_before record;
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- By the token alone, whether its time is over or not. The length is asked after the read,
  -- which is so the same for whatever is wrong.
  SELECT s.id, s.firm_id, s.platform_job_id, s.step_kind, s.subject_kind, s.subject_id
    INTO opener.envelope
    FROM queue.platform_step AS s
   WHERE s.id = scope_begin_platform_step.step AND s.lease_hash = opener.hash AND s.state = 'ready';
  IF NOT FOUND OR octet_length(scope_begin_platform_step.token) <> 32 THEN
    answer := 'gone';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Read twice, before the step is held and after it: the wait for the step can be long.
  FOR reading IN 1..2 LOOP
    -- One statement, so that both rows are of one moment. The step and its job name the same
    -- firm, or both none: the reference holds it, and it is asked here all the same.
    SELECT j.state IN ('queued', 'running') AS is_open, j.purpose,
           j.concerned_firm_id IS NOT NULL AS names_firm,
           f.id AS firm_id, f.state AS firm_state, f.restricted_administration
      INTO opener.found_now
      FROM identity.platform_job AS j
      LEFT JOIN identity.firm AS f ON f.id = j.concerned_firm_id
     WHERE j.id = opener.envelope.platform_job_id
       AND j.concerned_firm_id IS NOT DISTINCT FROM opener.envelope.firm_id;

    answer := CASE
      WHEN NOT FOUND THEN 'gone'
      WHEN found_now.is_open IS NOT TRUE THEN 'ended'
      WHEN NOT found_now.names_firm THEN 'held'
      WHEN found_now.firm_id IS NULL THEN 'gone'
      ELSE 'opened'
    END;

    IF reading = 2 AND envelope.firm_id IS NOT NULL AND opener.found_now IS DISTINCT FROM opener.found_before THEN
      -- A scope is written that is not of now, and none can be written again: the error takes
      -- it away.
      RAISE EXCEPTION 'the job or the firm changed while the step was waited for: end the transaction'
        USING ERRCODE = 'serialization_failure';
    END IF;
    -- Without a firm the second reading is the answer, whatever the first one was. The step
    -- then stays held to the end of the transaction, which its caller ends.
    IF answer NOT IN ('opened', 'held') THEN
      RETURN NEXT;
      RETURN;
    END IF;
    EXIT WHEN reading = 2;

    IF answer = 'opened' THEN
      -- The scope first and the lock after it: a lock gives the transaction its identifier,
      -- and the writer refuses a transaction that has one.
      PERFORM platform.scope_write(found_now.firm_id, NULL, 'platform', 'platform', true, '{}', '{}', '{}',
        NULL, found_now.purpose);
      IF queue.platform_step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
        RAISE EXCEPTION 'the step changed while its scope was opened: end the transaction'
          USING ERRCODE = 'serialization_failure';
      END IF;
    ELSIF queue.platform_step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
      -- No scope is written that would have to be taken away. But a row is locked before it is
      -- judged as it has become: who waited here for a step that another holds by now has its
      -- lock all the same, and an identifier. The next holder's opener waits until this
      -- transaction ends, so whoever is told "gone" ends it.
      answer := 'gone';
      RETURN NEXT;
      RETURN;
    END IF;
    found_before := found_now;
  END LOOP;

  step_id := envelope.id;
  job_id := envelope.platform_job_id;
  kind := envelope.step_kind;
  subject_kind := envelope.subject_kind;
  subject_id := envelope.subject_id;
  purpose := found_now.purpose;
  firm_id := found_now.firm_id;
  firm_state := found_now.firm_state;
  restricted_administration := found_now.restricted_administration;
  RETURN NEXT;
END
$$;


ALTER FUNCTION platform.scope_begin_platform_step(step uuid, token bytea) OWNER TO rcm_owner_scope;

--
-- Name: scope_begin_step(uuid, bytea); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_begin_step(step uuid, token bytea) RETURNS TABLE(answer text, step_id uuid, job_id uuid, kind text, subject_kind text, subject_id uuid, purpose text, account_id uuid, firm_id uuid, firm_state text, restricted_administration boolean, every_practice boolean, practices uuid[], permissions text[], marks text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
-- As in the staff opener: a name without its owner is the column's, so what is handed over
-- and what is kept here are written with theirs.
#variable_conflict use_column
<<opener>>
DECLARE
  hash constant bytea := sha256(scope_begin_step.token);
  envelope record;
  found_now record;
  found_before record;
BEGIN
  -- Once: before anything is read, so that a call after a write learns nothing.
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is opened first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- The rows are read as they are now, and not as they were at the first statement of a
  -- transaction of another level: there a person who was stopped since would still open.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a scope is opened in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- By the token alone, whether its time is over or not: until the step is taken again the
  -- lease is its holder's. The length is asked after the read, which is so the same for
  -- whatever is wrong.
  SELECT s.id, s.firm_id, s.job_id, s.step_kind, s.purpose, s.subject_kind, s.subject_id
    INTO opener.envelope
    FROM queue.step AS s
   WHERE s.id = scope_begin_step.step AND s.lease_hash = opener.hash AND s.state = 'ready';
  IF NOT FOUND OR octet_length(scope_begin_step.token) <> 32 THEN
    answer := 'gone';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Read twice, before the step is held and after it: the wait for the step can be long, and
  -- the scope has to be written before it (see below).
  FOR reading IN 1..2 LOOP
    -- One statement, so that every row is of one moment. The rights are read as the staff
    -- opener reads them; its conditions stand here a second time.
    SELECT (SELECT CASE k.role WHEN 'job_interactive' THEN 'rcm_job_interactive'
                               WHEN 'job_normal' THEN 'rcm_job_normal'
                               WHEN 'job_bulk' THEN 'rcm_job_bulk' END
              FROM queue.step_kind AS k WHERE k.code = opener.envelope.step_kind) = session_user AS is_its_login,
           j.state IN ('queued', 'running') AS is_open,
           f.id AS firm_id, f.state AS firm_state, f.restricted_administration,
           a.id AS account_id, a.kind = 'firm_user' AND a.state = 'active' AS works,
           j.all_practices,
           j.practices_resolved AND CASE WHEN j.all_practices THEN assigned.everywhere
                                         ELSE named.kept = j.practice_count AND named.lost = 0 END AS has_rights,
           CASE WHEN j.all_practices THEN '{}' ELSE named.ids END AS practices,
           held.names, held.marks,
           (SELECT CASE k.purpose_from WHEN 'job' THEN j.purpose WHEN 'step' THEN opener.envelope.purpose END
              FROM queue.step_kind AS k WHERE k.code = opener.envelope.step_kind) AS purpose
      INTO opener.found_now
      FROM identity.job AS j
      JOIN identity.firm AS f ON f.id = j.firm_id
      JOIN identity.account AS a ON a.firm_id = j.firm_id AND a.id = j.started_by
     CROSS JOIN LATERAL (
       SELECT EXISTS (SELECT FROM identity.practice_assignment AS p
                       WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                         AND p.state = 'in_force' AND p.all_practices) AS everywhere
     ) AS assigned
     CROSS JOIN LATERAL (
       -- An assignment stays when its practice is archived, so the practice is asked too.
       SELECT coalesce(array_agg(n.practice_id ORDER BY n.practice_id), '{}') AS ids,
              count(*) AS kept,
              count(*) FILTER (WHERE NOT (
                EXISTS (SELECT FROM identity.practice AS c
                         WHERE c.firm_id = n.firm_id AND c.id = n.practice_id
                           AND c.state IN ('setup', 'active'))
                AND (assigned.everywhere
                     OR EXISTS (SELECT FROM identity.practice_assignment AS p
                                 WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                                   AND p.state = 'in_force' AND p.practice_id = n.practice_id))
              )) AS lost
         FROM identity.job_practice AS n
        WHERE n.firm_id = j.firm_id AND n.job_id = j.id
     ) AS named
     CROSS JOIN LATERAL (
       SELECT coalesce(array_agg(pair.name ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS names,
              coalesce(array_agg(pair.scope_mark ORDER BY pair.name COLLATE "C", pair.scope_mark COLLATE "C"), '{}') AS marks
         FROM (SELECT DISTINCT p.name, rp.scope_mark
                 FROM identity.role_grant AS g
                 JOIN identity.role AS r ON r.code = g.role_code AND r.state = 'in_force'
                 JOIN identity.role_permission AS rp ON rp.role_id = r.id
                 JOIN identity.permission AS p ON p.id = rp.permission_id AND p.state = 'in_force'
                WHERE g.firm_id = a.firm_id AND g.account_id = a.id AND g.state = 'in_force') AS pair
     ) AS held
     WHERE j.firm_id = opener.envelope.firm_id AND j.id = opener.envelope.job_id;

    IF reading = 2 THEN
      -- Anything else than before, be it a right more, and the scope is not that of now. It is
      -- written and cannot be written again: the error takes it away.
      IF opener.found_now IS DISTINCT FROM opener.found_before THEN
        RAISE EXCEPTION 'the job, the firm or the rights changed while the step was waited for: end the transaction'
          USING ERRCODE = 'serialization_failure';
      END IF;
      EXIT;
    END IF;

    -- A step without its job, or a job without its person, is one the references refuse.
    answer := CASE
      WHEN NOT FOUND THEN 'gone'
      -- Before anything that says how the job stands. The same as for a step that is not the
      -- caller's: the caller lets go of it, and ends, counts and stops nothing.
      WHEN found_now.is_its_login IS NOT TRUE THEN 'gone'
      WHEN found_now.is_open IS NOT TRUE THEN 'ended'
      WHEN found_now.firm_state = 'closed' THEN 'firm_closed'
      WHEN found_now.works IS NOT TRUE THEN 'person_stopped'
      WHEN found_now.has_rights IS NOT TRUE THEN 'rights_gone'
      ELSE 'opened'
    END;
    IF answer <> 'opened' THEN
      RETURN NEXT;
      RETURN;
    END IF;

    -- The scope first and the lock after it: a lock gives the transaction its identifier, and
    -- the writer refuses a transaction that has one. The step can have changed since it was
    -- read, and then the scope that is written must not be used: the error takes it away.
    PERFORM platform.scope_write(found_now.firm_id, found_now.account_id, 'job', 'person',
      found_now.all_practices, found_now.practices, found_now.names, found_now.marks, NULL, found_now.purpose);
    IF queue.step_hold(opener.envelope.id, opener.hash) IS NOT TRUE THEN
      RAISE EXCEPTION 'the step changed while its scope was opened: end the transaction'
        USING ERRCODE = 'serialization_failure';
    END IF;
    found_before := found_now;
  END LOOP;

  step_id := envelope.id;
  job_id := envelope.job_id;
  kind := envelope.step_kind;
  subject_kind := envelope.subject_kind;
  subject_id := envelope.subject_id;
  purpose := found_now.purpose;
  account_id := found_now.account_id;
  firm_id := found_now.firm_id;
  firm_state := found_now.firm_state;
  restricted_administration := found_now.restricted_administration;
  every_practice := found_now.all_practices;
  practices := found_now.practices;
  permissions := found_now.names;
  marks := found_now.marks;
  RETURN NEXT;
END
$$;


ALTER FUNCTION platform.scope_begin_step(step uuid, token bytea) OWNER TO rcm_owner_scope;

--
-- Name: scope_firm(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_firm() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (encode(SUBSTRING(platform.scope_checked() FROM 7 FOR 16), 'hex'::text))::uuid;


ALTER FUNCTION platform.scope_firm() OWNER TO rcm_owner_scope;

--
-- Name: scope_has(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_has(code text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN CASE WHEN (platform.scope_checked() IS NOT NULL) THEN (code = ANY (string_to_array(current_setting('rcm.scope_permissions'::text, true), ','::text))) ELSE NULL::boolean END;


ALTER FUNCTION platform.scope_has(code text) OWNER TO rcm_owner_scope;

--
-- Name: scope_is_of_staff(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_is_of_staff() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (platform.scope_kind() = 'staff'::text);


ALTER FUNCTION platform.scope_is_of_staff() OWNER TO rcm_owner_scope;

--
-- Name: scope_key_renew(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_key_renew() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  secret bytea;
BEGIN
  SELECT string_agg(uuid_send(gen_random_uuid()), ''::bytea) INTO STRICT secret
    FROM generate_series(1, 4);
  -- Newer than every key there is, also when the clock has stepped back: otherwise the
  -- new key would be the one this call removes.
  INSERT INTO platform.scope_key (inner_pad, outer_pad, made_at)
  SELECT string_agg(set_byte(decode('00', 'hex'), 0, get_byte(secret, at) # 54), ''::bytea ORDER BY at),
         string_agg(set_byte(decode('00', 'hex'), 0, get_byte(secret, at) # 92), ''::bytea ORDER BY at),
         greatest(clock_timestamp(),
                  (SELECT max(k.made_at) + interval '1 microsecond' FROM platform.scope_key AS k))
    FROM generate_series(0, 63) AS at;
  DELETE FROM platform.scope_key AS old
   WHERE old.id NOT IN (SELECT kept.id FROM platform.scope_key AS kept
                         ORDER BY kept.made_at DESC, kept.id DESC LIMIT 2);
END
$$;


ALTER FUNCTION platform.scope_key_renew() OWNER TO rcm_owner_scope;

--
-- Name: scope_list(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_list(listed text) RETURNS bytea
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    RETURN (int4send(COALESCE(cardinality(string_to_array(NULLIF(listed, ''::text), ','::text)), 0)) || sha256(convert_to(listed, 'UTF8'::name)));


ALTER FUNCTION platform.scope_list(listed text) OWNER TO rcm_owner_scope;

--
-- Name: scope_origin(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_origin() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (ARRAY['person'::text, 'agent'::text, 'import'::text, 'rule_run'::text, 'platform'::text])[get_byte(platform.scope_checked(), 39)];


ALTER FUNCTION platform.scope_origin() OWNER TO rcm_owner_scope;

--
-- Name: scope_purpose(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_purpose() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN convert_from(SUBSTRING(platform.scope_checked() FROM 223), 'UTF8'::name);


ALTER FUNCTION platform.scope_purpose() OWNER TO rcm_owner_scope;

--
-- Name: scope_session(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_session() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN NULLIF((encode(SUBSTRING(platform.scope_checked() FROM 206 FOR 16), 'hex'::text))::uuid, '00000000-0000-0000-0000-000000000000'::uuid);


ALTER FUNCTION platform.scope_session() OWNER TO rcm_owner_scope;

--
-- Name: scope_write(uuid, uuid, text, text, boolean, uuid[], text[], text[], uuid, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], marks text[], session uuid, purpose text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  nobody constant uuid := '00000000-0000-0000-0000-000000000000';
  kind_code constant integer :=
    array_position(ARRAY['staff', 'portal', 'operator', 'job', 'platform', 'link'], kind);
  origin_code constant integer :=
    array_position(ARRAY['person', 'agent', 'import', 'rule_run', 'platform'], origin);
  practice_list text;
  permission_list text;
  firm_list text;
  assigned_list text;
  present record;
  head bytea;
BEGIN
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is written once in a transaction, before anything else is written'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF firm IS NULL OR firm = nobody OR account = nobody OR kind_code IS NULL OR origin_code IS NULL
     OR every_practice IS NULL OR practices IS NULL OR permissions IS NULL OR marks IS NULL OR purpose IS NULL
     OR array_position(practices, NULL) IS NOT NULL
     OR session = nobody OR (kind IN ('staff', 'portal', 'operator')) <> (session IS NOT NULL)
     -- The two lists are read side by side: where one is the longer, the other gives null.
     OR EXISTS (SELECT FROM unnest(permissions, marks) AS held (code, mark)
                 WHERE held.code IS NULL OR held.mark IS NULL OR held.code !~ '^[a-z][a-z0-9_.]*$')
     OR purpose !~ '^[a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'a scope cannot be written from these values'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k.inner_pad, k.outer_pad INTO present
    FROM platform.scope_key AS k ORDER BY k.made_at DESC, k.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no key signs a scope: the migration run makes one'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  practice_list := coalesce(
    (SELECT string_agg(listed.practice::text, ',' ORDER BY listed.practice)
       FROM (SELECT DISTINCT unnest(practices) AS practice) AS listed), '');
  -- Each permission by its marks: any mark at all, that of the whole firm, that of the
  -- assigned practices. One that came with several marks stands in each list it belongs to.
  SELECT coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C"), ''),
         coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C") FILTER (WHERE listed.of_firm), ''),
         coalesce(string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C") FILTER (WHERE listed.of_assigned), '')
    INTO permission_list, firm_list, assigned_list
    FROM (SELECT held.code, bool_or(held.mark = 'firm') AS of_firm, bool_or(held.mark = 'assigned') AS of_assigned
            FROM unnest(permissions, marks) AS held (code, mark) GROUP BY held.code) AS listed;
  -- Typed values in a fixed order, each of a stated length, so that no two scopes give the
  -- same bytes. With pg_current_xact_id() the transaction has its identifier.
  head := decode('73636f706503', 'hex')
    || uuid_send(firm) || uuid_send(coalesce(account, nobody))
    || set_byte(decode('00', 'hex'), 0, kind_code) || set_byte(decode('00', 'hex'), 0, origin_code)
    || set_byte(decode('00', 'hex'), 0, every_practice::integer)
    || int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id())
    || platform.scope_list(practice_list) || platform.scope_list(permission_list)
    || platform.scope_list(firm_list) || platform.scope_list(assigned_list)
    || uuid_send(coalesce(session, nobody))
    || set_byte(decode('00', 'hex'), 0, octet_length(purpose)) || convert_to(purpose, 'UTF8');
  PERFORM set_config('rcm.scope_practices', practice_list, true),
          set_config('rcm.scope_permissions', permission_list, true),
          set_config('rcm.scope_permissions_firm', firm_list, true),
          set_config('rcm.scope_permissions_assigned', assigned_list, true),
          set_config('rcm.scope_head',
                     encode(head || sha256(present.outer_pad || sha256(present.inner_pad || head)), 'hex'),
                     true);
END
$_$;


ALTER FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], marks text[], session uuid, purpose text) OWNER TO rcm_owner_scope;

--
-- Name: session_add(uuid, bigint, boolean, bytea, uuid, inet, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.session_add(passkey uuid, counter bigint, backup_state boolean, token_hash bytea, over uuid, source_address inet, device_type text) RETURNS TABLE(added boolean, ended uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  UPDATE identity.passkey AS p
     SET signature_count = session_add.counter, backup_state = session_add.backup_state,
         last_used_at = moment, version = p.version + 1
   WHERE p.id = session_add.passkey AND p.firm_id = (SELECT platform.scope_firm())
     AND p.account_id = (SELECT platform.scope_account())
     AND (session_add.counter > p.signature_count
          OR (session_add.counter = 0 AND p.signature_count = 0));
  added := FOUND;
  IF NOT added THEN
    RETURN NEXT;
    RETURN;
  END IF;
  INSERT INTO identity.session
         (id, firm_id, account_id, identifier_hash, started_at, last_activity_at,
          last_authenticated_at, state, sign_in_method, source_address, device_type)
  VALUES (platform.scope_session(), platform.scope_firm(), platform.scope_account(),
          session_add.token_hash, moment, moment, moment, 'active', 'passkey',
          session_add.source_address, session_add.device_type);
  UPDATE identity.session AS s
     SET state = 'ended', ended_at = greatest(moment, s.last_activity_at), end_cause = 'signed_in_again'
   WHERE s.id = session_add.over AND s.firm_id = (SELECT platform.scope_firm())
     AND s.account_id = (SELECT platform.scope_account()) AND s.state = 'active'
  RETURNING s.id INTO ended;
  RETURN NEXT;
END
$$;


ALTER FUNCTION platform.session_add(passkey uuid, counter bigint, backup_state boolean, token_hash bytea, over uuid, source_address inet, device_type text) OWNER TO rcm_owner_session;

--
-- Name: session_end(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.session_end(which uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  held record;
  passed text;
BEGIN
  PERFORM platform.session_scope_checked();
  IF session_end.which IS NULL THEN
    RAISE EXCEPTION 'the session to end is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  SELECT s.state, s.started_at, s.last_activity_at, f.idle_limit_minutes INTO held
    FROM identity.session AS s
    JOIN identity.firm AS f ON f.id = s.firm_id
   WHERE s.id = session_end.which AND s.firm_id = (SELECT platform.scope_firm())
     AND s.account_id = (SELECT platform.scope_account())
     FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF held.state = 'ended' THEN
    RETURN 'already';
  END IF;
  passed := platform.session_limit(held.started_at, held.last_activity_at, held.idle_limit_minutes,
    clock_timestamp());
  UPDATE identity.session AS s
     SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
         end_cause = CASE WHEN passed IS NOT NULL THEN passed
                          WHEN s.id = (SELECT platform.scope_session()) THEN 'signed_out'
                          ELSE 'ended_by_self' END
   WHERE s.id = session_end.which;
  RETURN CASE WHEN passed IS NULL THEN 'ended' ELSE 'already' END;
END
$$;


ALTER FUNCTION platform.session_end(which uuid) OWNER TO rcm_owner_session;

--
-- Name: session_end_at_limit(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.session_end_at_limit(session uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  passed text;
BEGIN
  SELECT platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, clock_timestamp())
    INTO passed
    FROM identity.session AS s
    JOIN identity.firm AS f ON f.id = s.firm_id
   WHERE s.id = session_end_at_limit.session AND s.firm_id = (SELECT platform.scope_firm())
     AND s.state = 'active'
     FOR NO KEY UPDATE OF s;
  IF passed IS NOT NULL THEN
    UPDATE identity.session AS s
       SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
           end_cause = passed
     WHERE s.id = session_end_at_limit.session;
  END IF;
  RETURN passed;
END
$$;


ALTER FUNCTION platform.session_end_at_limit(session uuid) OWNER TO rcm_owner_session;

--
-- Name: session_limit(timestamp with time zone, timestamp with time zone, smallint, timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.session_limit(started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_minutes smallint, moment timestamp with time zone) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE
    WHEN moment < passes.idle AND moment < passes.absolute THEN NULL
    WHEN passes.idle <= passes.absolute THEN 'idle_limit'
    ELSE 'absolute_limit'
  END
  FROM (SELECT last_activity_at + make_interval(mins => idle_minutes) AS idle,
               started_at + interval '12 hours' AS absolute) AS passes
$$;


ALTER FUNCTION platform.session_limit(started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_minutes smallint, moment timestamp with time zone) OWNER TO rcm_owner_scope;

--
-- Name: session_open(text, bigint, boolean, text, text, inet, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.session_open(credential text, counter bigint, backup_state boolean, token text, old_token text, source_address inet, device_type text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  begun constant uuid := platform.sign_in_ended(session_open.credential);
  hash constant bytea := sha256(convert_to(session_open.token, 'UTF8'));
  opened constant uuid := platform.scope_session();
  written record;
  why text;
BEGIN
  IF (session_open.token ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'a session is opened with a token of 32 bytes in base64url'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF session_open.counter IS NULL OR session_open.backup_state IS NULL
     OR session_open.source_address IS NULL THEN
    RAISE EXCEPTION 'a session is opened with what its passkey said and where it was'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  -- In any firm: a token that two sessions have opens neither.
  IF EXISTS (SELECT FROM identity.session AS s WHERE s.identifier_hash = hash) THEN
    RAISE EXCEPTION 'a session has this token' USING ERRCODE = 'unique_violation';
  END IF;

  -- By the rules of the opener. The account is held since the begin.
  IF NOT EXISTS (SELECT FROM identity.account AS a JOIN identity.firm AS f ON f.id = a.firm_id
                  WHERE a.id = platform.scope_account() AND a.firm_id = platform.scope_firm()
                    AND a.kind = 'firm_user' AND a.state = 'active' AND f.state <> 'closed') THEN
    why := 'account_state';
  ELSE
    SELECT w.added, w.ended INTO written
      FROM platform.session_add(begun, session_open.counter, session_open.backup_state, hash,
             (SELECT s.id FROM identity.session AS s
               WHERE s.identifier_hash = sha256(convert_to(session_open.old_token, 'UTF8'))
                 AND s.firm_id = platform.scope_firm()),
             session_open.source_address, session_open.device_type) AS w;
    IF NOT written.added THEN
      why := 'counter';
    END IF;
  END IF;
  IF why IS NOT NULL THEN
    PERFORM platform.sign_in_refused(why, session_open.source_address);
    RETURN NULL;
  END IF;
  PERFORM platform.audit_append('session.signed_in', 'done', record_type => 'session', record => opened,
    session => opened, source_address => session_open.source_address,
    detail => CASE WHEN written.ended IS NOT NULL THEN jsonb_build_object('ended_session', written.ended) END);
  RETURN opened;
END
$_$;


ALTER FUNCTION platform.session_open(credential text, counter bigint, backup_state boolean, token text, old_token text, source_address inet, device_type text) OWNER TO rcm_owner_scope;

--
-- Name: session_resolve(text, text, boolean); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.session_resolve(token text, host text, activity boolean) RETURNS TABLE(session_id uuid, firm_id uuid, account_id uuid, class text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
-- As in the opener: a name without its owner is the column's.
#variable_conflict use_column
<<resolver>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
  found_now record;
  cause text;
BEGIN
  -- IS NOT TRUE: a null is none of them. The other hosts come with their modules.
  IF (session_resolve.token ~ '^[A-Za-z0-9_-]{43}$' AND session_resolve.host = 'staff'
      AND session_resolve.activity IS NOT NULL) IS NOT TRUE THEN
    RETURN;
  END IF;

  -- One read, with no lock, and by the rules of the opener but for the limits: whatever is wrong,
  -- nothing is written.
  SELECT s.id, s.firm_id, s.account_id, s.last_activity_at, f.idle_limit_minutes,
         platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, resolver.moment) AS passed
    INTO resolver.found_now
    FROM identity.session s
    JOIN identity.account a ON a.firm_id = s.firm_id AND a.id = s.account_id
    JOIN identity.firm f ON f.id = s.firm_id
   WHERE s.identifier_hash = sha256(convert_to(session_resolve.token, 'UTF8'))
     AND s.state = 'active'
     AND s.last_activity_at < resolver.moment + interval '1 minute'
     AND (SELECT count(*) FROM identity.session twin
           WHERE twin.identifier_hash = s.identifier_hash) = 1
     AND a.kind = 'firm_user' AND a.state = 'active'
     AND f.state <> 'closed';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Each write is under a scope of the session's firm, which holds nobody and no permission, and
  -- it is written first: a lock gives the transaction its identifier, and the writer refuses one
  -- that has it. That such a scope comes of the platform keeps the functions of a person shut.
  IF found_now.passed IS NOT NULL THEN
    PERFORM platform.scope_write(found_now.firm_id, NULL, 'staff', 'platform', false, '{}', '{}', '{}',
      found_now.id, 'session.limit');
    cause := platform.session_end_at_limit(found_now.id);
    IF cause IS NOT NULL THEN
      PERFORM platform.audit_append('session.ended_at_limit', 'done', record_type => 'session',
        record => found_now.id, detail => jsonb_build_object('cause', cause), session => found_now.id);
    END IF;
    RETURN;
  END IF;

  IF session_resolve.activity AND found_now.last_activity_at < resolver.moment - interval '10 seconds' THEN
    PERFORM platform.scope_write(found_now.firm_id, NULL, 'staff', 'platform', false, '{}', '{}', '{}',
      found_now.id, 'session.activity');
    -- One that is lost with the server ends a session early, and that is all: it waits for no disk.
    PERFORM set_config('synchronous_commit', 'off', true);
    -- Asked again, for the row can have been waited for: a session that has ended or passed its
    -- limit meanwhile is not used once more.
    UPDATE identity.session AS s SET last_activity_at = clock_timestamp()
     WHERE s.id = resolver.found_now.id AND s.state = 'active'
       AND s.last_activity_at < resolver.moment - interval '10 seconds'
       AND platform.session_limit(s.started_at, s.last_activity_at, resolver.found_now.idle_limit_minutes,
             clock_timestamp()) IS NULL;
    -- Nothing was written: another call used it and it is live, or it is a session no more.
    IF NOT FOUND AND NOT EXISTS (
      SELECT FROM identity.session AS s
       WHERE s.id = resolver.found_now.id AND s.state = 'active'
         AND platform.session_limit(s.started_at, s.last_activity_at, resolver.found_now.idle_limit_minutes,
               clock_timestamp()) IS NULL) THEN
      RETURN;
    END IF;
  END IF;
  session_id := found_now.id;
  firm_id := found_now.firm_id;
  account_id := found_now.account_id;
  class := 'staff';
  RETURN NEXT;
END
$_$;


ALTER FUNCTION platform.session_resolve(token text, host text, activity boolean) OWNER TO rcm_owner_scope;

--
-- Name: session_scope_checked(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.session_scope_checked() RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person') IS NOT TRUE THEN
    RAISE EXCEPTION 'sessions are listed and ended by a person of the staff'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;


ALTER FUNCTION platform.session_scope_checked() OWNER TO rcm_owner_session;

--
-- Name: sessions_end_of(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.sessions_end_of(account uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  ended integer;
BEGIN
  PERFORM platform.session_scope_checked();
  IF sessions_end_of.account IS NULL THEN
    RAISE EXCEPTION 'the user whose sessions end is named' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  WITH held AS (
    SELECT s.id FROM identity.session AS s
     WHERE s.firm_id = (SELECT platform.scope_firm()) AND s.account_id = sessions_end_of.account
       AND s.state = 'active'
     ORDER BY s.id
       FOR NO KEY UPDATE
  ), done AS (
    UPDATE identity.session AS s
       SET state = 'ended', ended_at = greatest(transaction_timestamp(), s.last_activity_at),
           end_cause = 'ended_by_administrator'
      FROM held WHERE s.id = held.id
    RETURNING s.id
  )
  SELECT (SELECT count(*) FROM done) INTO ended
    FROM identity.account AS a
   WHERE a.firm_id = (SELECT platform.scope_firm()) AND a.id = sessions_end_of.account;
  RETURN ended;
END
$$;


ALTER FUNCTION platform.sessions_end_of(account uuid) OWNER TO rcm_owner_session;

--
-- Name: sessions_of_self(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_session
--

CREATE FUNCTION platform.sessions_of_self() RETURNS TABLE(id uuid, started_at timestamp with time zone, last_activity_at timestamp with time zone, last_authenticated_at timestamp with time zone, sign_in_method text, device_type text, approximate_location text, of_this_request boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
-- The names of what is returned are names of columns too: a name without its owner is the column's.
#variable_conflict use_column
<<listing>>
DECLARE
  moment constant timestamp with time zone := clock_timestamp();
BEGIN
  PERFORM platform.session_scope_checked();
  RETURN QUERY
    SELECT s.id, s.started_at, s.last_activity_at, s.last_authenticated_at, s.sign_in_method,
           s.device_type, s.approximate_location, s.id = (SELECT platform.scope_session())
      FROM identity.session AS s
      JOIN identity.firm AS f ON f.id = s.firm_id
     WHERE s.firm_id = (SELECT platform.scope_firm()) AND s.account_id = (SELECT platform.scope_account())
       AND s.state = 'active'
       AND platform.session_limit(s.started_at, s.last_activity_at, f.idle_limit_minutes, listing.moment) IS NULL
       -- As the opener: a time that has not come yet, but for a clock that was set back.
       AND s.last_activity_at < listing.moment + interval '1 minute'
     ORDER BY s.last_activity_at DESC, s.id DESC
     LIMIT 50;
END
$$;


ALTER FUNCTION platform.sessions_of_self() OWNER TO rcm_owner_session;

--
-- Name: sign_in_begin(text, text, text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.sign_in_begin(credential text, challenge text, pre_session text) RETURNS TABLE(account_id uuid, public_key bytea, signature_count bigint, backup_eligible boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
#variable_conflict use_column
<<beginning>>
DECLARE
  kind constant text := 'passkey_sign_in';
  coming constant uuid := uuidv7();
  found_now record;
BEGIN
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a sign-in begins first in its transaction, and once'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- What another sign-in wrote while this one waited has to be seen.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a sign-in begins in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  -- One that two firms hold is of nobody, as a token of two sessions.
  SELECT p.id, p.firm_id, p.account_id INTO beginning.found_now
    FROM identity.passkey AS p
   WHERE p.credential_identifier = sign_in_begin.credential
     AND (SELECT count(*) FROM identity.passkey AS twin
           WHERE twin.credential_identifier = p.credential_identifier) = 1;
  IF NOT FOUND THEN
    PERFORM platform.challenge_spend(beginning.kind, sign_in_begin.challenge, sign_in_begin.pre_session);
    RETURN;
  END IF;
  -- The scope first: the writer refuses a transaction in which something was written. An error
  -- that is caught here takes the scope away again.
  BEGIN
    PERFORM platform.scope_write(found_now.firm_id, found_now.account_id, 'staff', 'platform', false,
      '{}', '{}', '{}', coming, 'session.open.' || replace(found_now.id::text, '-', ''));
    IF platform.challenge_mark(beginning.kind, sign_in_begin.challenge, sign_in_begin.pre_session, coming)
       IS NOT TRUE THEN
      RAISE EXCEPTION 'the challenge is not there' USING ERRCODE = 'no_data_found';
    END IF;
  EXCEPTION WHEN no_data_found THEN
    RETURN;
  END;
  PERFORM platform.signer_hold(found_now.account_id);
  RETURN QUERY SELECT * FROM platform.passkey_hold(found_now.id);
END
$$;


ALTER FUNCTION platform.sign_in_begin(credential text, challenge text, pre_session text) OWNER TO rcm_owner_scope;

--
-- Name: sign_in_ended(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.sign_in_ended(credential text) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  begun constant uuid :=
    substring(platform.scope_purpose() FROM '^session\.open\.([0-9a-f]{32})$')::uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM identity.passkey AS p
                  WHERE p.id = begun AND p.credential_identifier = sign_in_ended.credential)
     OR platform.challenge_end(platform.scope_session()) IS NOT TRUE THEN
    RAISE EXCEPTION 'no sign-in with this passkey is begun in this transaction'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN begun;
END
$_$;


ALTER FUNCTION platform.sign_in_ended(credential text) OWNER TO rcm_owner_scope;

--
-- Name: sign_in_failed(text, text, inet); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.sign_in_failed(credential text, why text, source_address inet) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM platform.sign_in_ended(sign_in_failed.credential);
  IF (sign_in_failed.why IN ('origin', 'relying_party', 'challenge', 'user_verification', 'signature',
        'counter', 'backup', 'form', 'algorithm', 'account_state')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a sign-in fails for a reason of the list' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF sign_in_failed.source_address IS NULL THEN
    RAISE EXCEPTION 'a sign-in fails from somewhere' USING ERRCODE = 'null_value_not_allowed';
  END IF;
  PERFORM platform.sign_in_refused(sign_in_failed.why, sign_in_failed.source_address);
END
$$;


ALTER FUNCTION platform.sign_in_failed(credential text, why text, source_address inet) OWNER TO rcm_owner_scope;

--
-- Name: sign_in_refused(text, inet); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.sign_in_refused(why text, source_address inet) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- The session of the scope never came to be; the writer of events asks for the scope's own.
  PERFORM platform.audit_append('session.sign_in_failed', 'failed', record_type => 'account',
    record => platform.scope_account(), reason_code => sign_in_refused.why,
    session => platform.scope_session(), source_address => sign_in_refused.source_address);
END
$$;


ALTER FUNCTION platform.sign_in_refused(why text, source_address inet) OWNER TO rcm_owner_scope;

--
-- Name: signer_hold(uuid); Type: FUNCTION; Schema: platform; Owner: rcm_owner_access
--

CREATE FUNCTION platform.signer_hold(account uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM FROM identity.account AS a
    WHERE a.id = signer_hold.account AND a.firm_id = (SELECT platform.scope_firm())
      FOR SHARE;
END
$$;


ALTER FUNCTION platform.signer_hold(account uuid) OWNER TO rcm_owner_access;

--
-- Name: step_cause(uuid, bytea); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.step_cause(step uuid, hash bytea) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  cause text;
BEGIN
  SELECT CASE
           WHEN (j.state IN ('queued', 'running')) IS NOT TRUE THEN 'ended'
           WHEN f.state = 'closed' THEN 'firm_closed'
           WHEN (a.kind = 'firm_user' AND a.state = 'active') IS NOT TRUE THEN 'person_stopped'
           WHEN (j.practices_resolved AND CASE WHEN j.all_practices THEN assigned.everywhere
                                               ELSE named.kept = j.practice_count AND named.lost = 0 END) IS NOT TRUE
             THEN 'rights_gone'
           ELSE 'opened'
         END
    INTO cause
    FROM queue.step AS s
    JOIN identity.job AS j ON j.firm_id = s.firm_id AND j.id = s.job_id
    JOIN identity.firm AS f ON f.id = j.firm_id
    JOIN identity.account AS a ON a.firm_id = j.firm_id AND a.id = j.started_by
   CROSS JOIN LATERAL (
     SELECT EXISTS (SELECT FROM identity.practice_assignment AS p
                     WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                       AND p.state = 'in_force' AND p.all_practices) AS everywhere
   ) AS assigned
   CROSS JOIN LATERAL (
     -- An assignment stays when its practice is archived, so the practice is asked too.
     SELECT count(*) AS kept,
            count(*) FILTER (WHERE NOT (
              EXISTS (SELECT FROM identity.practice AS c
                       WHERE c.firm_id = n.firm_id AND c.id = n.practice_id
                         AND c.state IN ('setup', 'active'))
              AND (assigned.everywhere
                   OR EXISTS (SELECT FROM identity.practice_assignment AS p
                               WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                                 AND p.state = 'in_force' AND p.practice_id = n.practice_id))
            )) AS lost
       FROM identity.job_practice AS n
      WHERE n.firm_id = j.firm_id AND n.job_id = j.id
   ) AS named
   WHERE s.id = step_cause.step AND s.lease_hash = step_cause.hash AND s.state = 'ready';
  -- A step without its job, or a job without its person, is one the references refuse.
  RETURN coalesce(cause, 'gone');
END
$$;


ALTER FUNCTION platform.step_cause(step uuid, hash bytea) OWNER TO rcm_owner_scope;

--
-- Name: step_kept(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.step_kept() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- The generated columns are not computed yet in the new row; they follow the firm, the
  -- kind, the purpose and the state.
  written constant text[] :=
    '{due_at,crashes,failures,lease_until,lease_hash,state,failed_code,failed_at,concerns,waits_kind,waits_of,waits_from}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state = 'failed' THEN
      RAISE EXCEPTION 'a failed step never changes: remove it and queue a new one'
        USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a step keeps its job, its kind, its subject and its purpose: queue a new one'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;


ALTER FUNCTION platform.step_kept() OWNER TO rcm_owner_tables;

--
-- Name: uuid7_floor(timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.uuid7_floor(instant timestamp with time zone) RETURNS uuid
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    RETURN ((lpad(to_hex((floor((EXTRACT(epoch FROM instant) * (1000)::numeric)))::bigint), 12, '0'::text) || repeat('0'::text, 20)))::uuid;


ALTER FUNCTION platform.uuid7_floor(instant timestamp with time zone) OWNER TO rcm_owner_tables;

--
-- Name: FUNCTION uuid7_floor(instant timestamp with time zone); Type: COMMENT; Schema: platform; Owner: rcm_owner_tables
--

COMMENT ON FUNCTION platform.uuid7_floor(instant timestamp with time zone) IS 'The smallest version 7 id of a millisecond: where a month of a monthly table begins';


--
-- Name: enqueue(uuid, text, text, uuid, timestamp with time zone, smallint); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'staff' OR platform.scope_origin() IS DISTINCT FROM 'person'
     OR firm IS NULL OR person IS NULL THEN
    RETURN 'not_allowed';
  END IF;
  -- Shared: whoever ends the job waits for the step, or this waits and finds the job ended.
  PERFORM FROM identity.job AS j
    WHERE j.firm_id = firm AND j.id = enqueue.job AND j.started_by = person
      AND j.state IN ('queued', 'running')
      FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'not_allowed';
  ELSIF NOT queue.step_is_right('firm', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN 'bad_step';
  END IF;
  RETURN queue.step_add(firm, job, step_kind, subject_kind, subject_id, due_at, priority);
END
$$;


ALTER FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) OWNER TO rcm_owner_queue;

--
-- Name: enqueue_platform(text, text, uuid, boolean, text, text, uuid, timestamp with time zone, smallint); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.enqueue_platform(purpose text, run text, concerned_firm uuid, recurring boolean, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) RETURNS TABLE(answer text, job uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  named bytea;
  key bytea;
  held record;
BEGIN
  IF purpose IS NULL OR recurring IS NULL OR (length(run) BETWEEN 1 AND 200) IS NOT TRUE
     OR NOT queue.step_is_right('platform', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;
  named := sha256(
    int4send(octet_length(convert_to(purpose, 'UTF8'))) || convert_to(purpose, 'UTF8')
    || int4send(octet_length(convert_to(run, 'UTF8'))) || convert_to(run, 'UTF8'));
  INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
  VALUES (enqueue_platform.purpose, named, concerned_firm, 'queued', enqueue_platform.recurring)
  ON CONFLICT (run_key) DO NOTHING;
  -- Shared, as the job of a firm: a run does not end between this and its step.
  SELECT j.id, j.concerned_firm_id, j.state INTO STRICT held
    FROM identity.platform_job AS j WHERE j.run_key = named
     FOR SHARE;
  -- The step would be of the firm of the run, and not of the one that is named.
  IF held.concerned_firm_id IS DISTINCT FROM concerned_firm THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;
  job := held.id;
  IF held.state NOT IN ('queued', 'running') THEN
    answer := 'ended';
    RETURN NEXT;
    RETURN;
  END IF;
  key := queue.step_key(step_kind, subject_kind, subject_id, due_at);
  INSERT INTO queue.platform_step (firm_id, platform_job_id, class, runtime, step_kind, subject_kind, subject_id,
                                   step_key, priority, due_at, crashes, failures, max_crashes, max_failures, state)
  SELECT held.concerned_firm_id, held.id, k.class, k.runtime, k.code,
         enqueue_platform.subject_kind, enqueue_platform.subject_id,
         key, enqueue_platform.priority, enqueue_platform.due_at, 0, 0, k.max_crashes, k.max_failures, 'ready'
    FROM queue.step_kind AS k
   WHERE k.code = enqueue_platform.step_kind
  ON CONFLICT ON CONSTRAINT platform_step_key_of_job DO NOTHING;
  answer := CASE
    WHEN FOUND THEN 'queued'
    WHEN EXISTS (SELECT FROM queue.platform_step AS s
                  WHERE s.platform_job_id = held.id AND s.step_key = key AND s.state = 'failed') THEN 'failed'
    ELSE 'there'
  END;
  RETURN NEXT;
END
$$;


ALTER FUNCTION queue.enqueue_platform(purpose text, run text, concerned_firm uuid, recurring boolean, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) OWNER TO rcm_owner_queue;

--
-- Name: extend(uuid[], bytea[]); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.extend(ids uuid[], tokens bytea[]) RETURNS TABLE(id uuid, answer text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    AS $$
DECLARE
  over constant text[] := '{done,failed,stopped}';
  given record;
  hash bytea;
  mine record;
  is_over boolean;
BEGIN
  -- Of two lengths, the shorter is filled up with nothing, which is refused.
  IF (cardinality(ids) <= 200 AND tokens IS NOT NULL) IS NOT TRUE
     OR EXISTS (SELECT FROM unnest(ids, tokens) AS pair (step, token)
                 WHERE pair.step IS NULL OR (octet_length(pair.token) = 32) IS NOT TRUE) THEN
    RAISE EXCEPTION 'an extension names at most 200 steps, each with its token of 32 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR given IN
    SELECT pair.step, pair.token FROM unnest(ids, tokens) WITH ORDINALITY AS pair (step, token, place)
     ORDER BY pair.step, pair.place
  LOOP
    id := given.step;
    hash := sha256(given.token);
    SELECT 'firm' AS side, s.firm_id, s.job_id AS job INTO mine
      FROM queue.step AS s WHERE s.id = given.step AND s.lease_hash = hash
       FOR NO KEY UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      SELECT 'platform' AS side, s.firm_id, s.platform_job_id AS job INTO mine
        FROM queue.platform_step AS s WHERE s.id = given.step AND s.lease_hash = hash
         FOR NO KEY UPDATE SKIP LOCKED;
    END IF;
    IF NOT FOUND THEN
      -- Not to be locked, or not the caller's: the token says which, and nothing else does.
      answer := CASE
        WHEN EXISTS (SELECT FROM queue.step AS s WHERE s.id = given.step AND s.lease_hash = hash)
          OR EXISTS (SELECT FROM queue.platform_step AS s WHERE s.id = given.step AND s.lease_hash = hash)
        THEN 'held' ELSE 'gone' END;
      RETURN NEXT;
      CONTINUE;
    END IF;
    IF mine.side = 'firm' THEN
      SELECT j.state = ANY (over) INTO STRICT is_over
        FROM identity.job AS j WHERE j.firm_id = mine.firm_id AND j.id = mine.job;
    ELSE
      SELECT j.state = ANY (over) INTO STRICT is_over
        FROM identity.platform_job AS j WHERE j.id = mine.job;
    END IF;
    IF is_over THEN
      answer := 'ended';
    ELSIF mine.side = 'firm' THEN
      UPDATE queue.step AS s SET lease_until = greatest(s.lease_until, clock_timestamp() + queue.lease_time()) WHERE s.id = given.step;
      answer := 'extended';
    ELSE
      UPDATE queue.platform_step AS s SET lease_until = greatest(s.lease_until, clock_timestamp() + queue.lease_time()) WHERE s.id = given.step;
      answer := 'extended';
    END IF;
    RETURN NEXT;
  END LOOP;
END
$$;


ALTER FUNCTION queue.extend(ids uuid[], tokens bytea[]) OWNER TO rcm_owner_queue;

--
-- Name: job_open(text, boolean, uuid[], text, text, uuid, timestamp with time zone, smallint); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.job_open(purpose text, all_practices boolean, practices uuid[], step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) RETURNS TABLE(answer text, job uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  person constant uuid := platform.scope_account();
  asked record;
  listed integer;
BEGIN
  -- A person of a firm, by their own act: no operator, no job, no agent in the name of a
  -- person, and nobody without a scope.
  IF platform.scope_kind() IS DISTINCT FROM 'staff' OR platform.scope_origin() IS DISTINCT FROM 'person'
     OR firm IS NULL OR person IS NULL THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  -- One of the permissions is enough, as everywhere. An operation that asks for none is not
  -- open here: work in the background is never everybody's. An operation that is not there
  -- looks like one without the right to it. The one permission reaches every practice of the
  -- job, or the firm for a job of all of them; a list that is refused below is asked about as
  -- the firm, so that no more than 500 practices are ever asked about here.
  SELECT o.proof, o.second_person INTO asked
    FROM platform.operation AS o
   WHERE o.name = job_open.purpose
     AND EXISTS (SELECT FROM unnest(o.permissions) AS needed (code)
                  WHERE platform.scope_reaches(needed.code, NULL)
                     OR (NOT all_practices AND cardinality(practices) BETWEEN 1 AND 500
                         AND NOT EXISTS (SELECT FROM unnest(practices) AS named (id)
                                          WHERE platform.scope_reaches(needed.code, named.id) IS NOT TRUE)));
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  -- A proof or a second person is not tested here yet, so what asks for one is not opened;
  -- and neither is what does not say.
  IF asked.proof IS DISTINCT FROM 'none' OR asked.second_person IS DISTINCT FROM 'none' THEN
    RETURN QUERY SELECT 'not_yet', NULL::uuid;
    RETURN;
  END IF;
  -- All, for a scope of all and with no name beside it; or 1 to 500 names, each once and each
  -- one that the scope holds. A scope of all holds the practices of its firm.
  listed := cardinality(practices);
  IF (CASE
        WHEN all_practices THEN listed = 0 AND platform.scope_all()
        ELSE NOT all_practices AND listed BETWEEN 1 AND 500
             AND listed = (SELECT count(DISTINCT named.id) FROM unnest(practices) AS named (id))
             AND CASE
                   WHEN platform.scope_all() THEN listed = (
                     SELECT count(*) FROM identity.practice AS p
                      WHERE p.firm_id = firm AND p.id = ANY (practices))
                   ELSE practices <@ platform.scope_practices()
                 END
      END) IS NOT TRUE THEN
    RETURN QUERY SELECT 'not_allowed', NULL::uuid;
    RETURN;
  END IF;
  IF NOT queue.step_is_right('firm', step_kind, subject_kind, subject_id, due_at, priority) THEN
    RETURN QUERY SELECT 'bad_step', NULL::uuid;
    RETURN;
  END IF;

  -- A job begins with practices that are not known; they are added, and then they are known.
  INSERT INTO identity.job AS j (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
  VALUES (firm, person, job_open.purpose, job_open.all_practices, 0, false, 'queued')
  RETURNING j.id INTO STRICT job;
  INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
  SELECT firm, job, named.id FROM unnest(practices) AS named (id) ORDER BY named.id;
  UPDATE identity.job AS j SET practices_resolved = true, practice_count = listed
   WHERE j.firm_id = firm AND j.id = job;
  PERFORM queue.step_add(firm, job, step_kind, subject_kind, subject_id, due_at, priority);
  answer := 'opened';
  RETURN NEXT;
END
$$;


ALTER FUNCTION queue.job_open(purpose text, all_practices boolean, practices uuid[], step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) OWNER TO rcm_owner_queue;

--
-- Name: job_settle(integer); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.job_settle(n integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET enable_sort TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  jobs uuid[];
  settled integer;
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a settling is of 1 to 1000 jobs' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'jobs are settled where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a settling is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs are settled in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT array_agg(o.id) INTO jobs
    FROM (SELECT j.id FROM identity.job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
                   ORDER BY s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.step AS s
           WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
           ORDER BY s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;


ALTER FUNCTION queue.job_settle(n integer) OWNER TO rcm_owner_queue;

--
-- Name: job_stop(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.job_stop(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  hash constant bytea := sha256(token);
  firm uuid;
  job uuid;
  cause text;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a job is stopped by the identifier and the token of a step'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a job is stopped where no scope was opened' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a job is stopped in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.job_id INTO firm, job
    FROM queue.step AS s
   WHERE s.id = job_stop.step AND s.lease_hash = hash AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- Asked twice: before the job is waited for, so that a step that would open waits for
  -- nobody, and when the job is held. The wait can be long: a right that is back since then,
  -- or a job that has ended, is judged as it is now.
  FOR reading IN 1..2 LOOP
    cause := platform.step_cause(step, hash);
    IF cause = 'opened' THEN
      RETURN 'not_stopped';
    ELSIF cause = 'gone' THEN
      RETURN 'gone';
    END IF;
    IF reading = 1 THEN
      -- The steps of the job are looked up by the job alone, and only then by what they are and
      -- in their order: asked for at once, they are looked for among the steps of everybody.
      SELECT array_agg(o.id) INTO others
        FROM (SELECT s.id FROM queue.step AS s
               WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.step AS w
                                        WHERE w.firm_id = firm AND w.job_id = job))
                 AND s.state = 'ready' AND s.id <> job_stop.step
               ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
      PERFORM FROM identity.job AS j WHERE j.firm_id = firm AND j.id = job FOR NO KEY UPDATE;
    END IF;
  END LOOP;

  DELETE FROM queue.step AS s WHERE s.id = ANY (array_append(others, job_stop.step));
  IF cause = 'ended' THEN
    RETURN 'removed';
  END IF;
  -- A cause that is not among these is none, and the table refuses a stopped job without one.
  UPDATE identity.job AS j
     SET state = 'stopped', finished_at = clock_timestamp(),
         end_cause = CASE cause WHEN 'person_stopped' THEN 'user_gone'
                                WHEN 'rights_gone' THEN 'right_gone'
                                WHEN 'firm_closed' THEN 'firm_closed' END
   WHERE j.firm_id = firm AND j.id = job;
  RETURN 'stopped';
END
$$;


ALTER FUNCTION queue.job_stop(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: lease_time(); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.lease_time() RETURNS interval
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN '00:01:30'::interval;


ALTER FUNCTION queue.lease_time() OWNER TO rcm_owner_queue;

--
-- Name: platform_job_drop(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_job_drop(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  job uuid;
  is_open boolean;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step of an ended job is removed by its identifier and its token'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a step of an ended job is removed where no scope was opened'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step of an ended job is removed in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.platform_job_id INTO job
    FROM queue.platform_step AS s
   WHERE s.id = platform_job_drop.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  IF (SELECT j.state IN ('queued', 'running') FROM identity.platform_job AS j WHERE j.id = job) THEN
    RETURN 'not_ended';
  END IF;
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.platform_step AS w WHERE w.platform_job_id = job))
             AND s.state = 'ready' AND s.id <> platform_job_drop.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.platform_job AS j WHERE j.id = job
     FOR NO KEY UPDATE;
  IF is_open THEN
    RETURN 'not_ended';
  END IF;
  DELETE FROM queue.platform_step AS s WHERE s.id = ANY (array_append(others, platform_job_drop.step));
  RETURN 'removed';
END
$$;


ALTER FUNCTION queue.platform_job_drop(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: platform_job_settle(integer); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_job_settle(n integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET enable_sort TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  jobs uuid[];
  settled integer;
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a settling is of 1 to 1000 jobs' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'jobs are settled where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a settling is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs are settled in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT array_agg(o.id) INTO jobs
    FROM (SELECT j.id FROM identity.platform_job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'ready'
                   ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.platform_job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.platform_step AS s
           WHERE s.platform_job_id = j.id AND s.state = 'ready'
           ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;


ALTER FUNCTION queue.platform_job_settle(n integer) OWNER TO rcm_owner_queue;

--
-- Name: platform_step_fail(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_step_fail(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id INTO firm, job
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_fail.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The steps of the job are looked up by the job alone, and only then by what they are and in
  -- their order: asked for at once, they are looked for among the steps of everybody.
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.platform_step AS w WHERE w.platform_job_id = job))
             AND s.state = 'ready' AND s.id <> platform_step_fail.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  -- A job that has ended stays as it ended.
  UPDATE identity.platform_job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = job AND j.state IN ('queued', 'running');
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
         failures = s.max_failures, crashes = 0, lease_until = NULL, lease_hash = NULL
   WHERE s.id = platform_step_fail.step;
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'job_ended', failed_at = now(), lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (others);
  RETURN 'failed';
END
$$;


ALTER FUNCTION queue.platform_step_fail(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: platform_step_finish(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_step_finish(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  is_open boolean;
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id INTO firm, job
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_finish.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- One end of a job after the other, each to its commit: the last one counts none left. A
  -- step that is being queued holds the job too, and is there when the count is made.
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.platform_job AS j WHERE j.id = job
     FOR NO KEY UPDATE;
  DELETE FROM queue.platform_step AS s WHERE s.id = platform_step_finish.step;
  IF NOT is_open THEN
    RETURN 'finished';
  END IF;
  IF EXISTS (SELECT FROM queue.platform_step AS s WHERE s.platform_job_id = job) THEN
    UPDATE identity.platform_job AS j SET state = 'running' WHERE j.id = job AND j.state = 'queued';
    RETURN 'finished';
  END IF;
  UPDATE identity.platform_job AS j SET state = 'done', finished_at = clock_timestamp() WHERE j.id = job;
  RETURN 'job_done';
END
$$;


ALTER FUNCTION queue.platform_step_finish(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: platform_step_hold(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_step_hold(step uuid, hash bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM FROM queue.platform_step AS s
    WHERE s.id = platform_step_hold.step AND s.lease_hash = platform_step_hold.hash AND s.state = 'ready'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;


ALTER FUNCTION queue.platform_step_hold(step uuid, hash bytea) OWNER TO rcm_owner_queue;

--
-- Name: platform_step_retry(uuid, bytea, integer, boolean); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  is_last boolean;
BEGIN
  IF step IS NULL OR token IS NULL OR (wait_seconds BETWEEN 0 AND 86400) IS NOT TRUE OR counted IS NULL THEN
    RAISE EXCEPTION 'a step goes back by its identifier and its token, for 0 to 86400 seconds, counted or not'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.firm_id, s.platform_job_id, s.failures >= s.max_failures - 1 INTO firm, job, is_last
    FROM queue.platform_step AS s
   WHERE s.id = platform_step_retry.step AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF (CASE WHEN firm IS NULL THEN platform.scope_kind() IS NULL
           ELSE platform.scope_kind() = 'platform' AND platform.scope_firm() = firm END) IS NOT TRUE THEN
    RAISE EXCEPTION 'a platform step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF counted AND is_last THEN
    RETURN 'used_up';
  END IF;

  -- Locks and writes the job only when this is the first end of a step of it.
  UPDATE identity.platform_job AS j SET state = 'running' WHERE j.id = job AND j.state = 'queued';
  UPDATE queue.platform_step AS s
     SET failures = s.failures + counted::integer,
         crashes = CASE WHEN counted THEN 0 ELSE greatest(s.crashes - 1, 0) END,
         lease_until = NULL, lease_hash = NULL,
         due_at = clock_timestamp() + make_interval(secs => wait_seconds)
   WHERE s.id = platform_step_retry.step;
  RETURN 'waits';
END
$$;


ALTER FUNCTION queue.platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) OWNER TO rcm_owner_queue;

--
-- Name: step_add(uuid, uuid, text, text, uuid, timestamp with time zone, smallint); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_add(firm uuid, job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  key constant bytea := queue.step_key(step_kind, subject_kind, subject_id, due_at);
BEGIN
  INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                          priority, due_at, crashes, failures, max_crashes, max_failures, state)
  SELECT step_add.firm, step_add.job, k.class, k.runtime, k.code, step_add.subject_kind, step_add.subject_id,
         key, step_add.priority, step_add.due_at, 0, 0, k.max_crashes, k.max_failures, 'ready'
    FROM queue.step_kind AS k
   WHERE k.code = step_add.step_kind
  ON CONFLICT ON CONSTRAINT step_key_of_job DO NOTHING;
  IF FOUND THEN
    RETURN 'queued';
  END IF;
  RETURN CASE WHEN EXISTS (SELECT FROM queue.step AS s
                            WHERE s.firm_id = step_add.firm AND s.job_id = step_add.job
                              AND s.step_key = key AND s.state = 'failed')
              THEN 'failed' ELSE 'there' END;
END
$$;


ALTER FUNCTION queue.step_add(firm uuid, job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) OWNER TO rcm_owner_queue;

--
-- Name: step_fail(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_fail(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  others uuid[];
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id INTO job
    FROM queue.step AS s
   WHERE s.id = step_fail.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- The steps of the job are looked up by the job alone, and only then by what they are and in
  -- their order: asked for at once, they are looked for among the steps of everybody.
  SELECT array_agg(o.id) INTO others
    FROM (SELECT s.id FROM queue.step AS s
           WHERE s.id = ANY (ARRAY(SELECT w.id FROM queue.step AS w
                                    WHERE w.firm_id = firm AND w.job_id = job))
             AND s.state = 'ready' AND s.id <> step_fail.step
           ORDER BY s.id FOR NO KEY UPDATE SKIP LOCKED) AS o;
  -- A job that has ended keeps its state and its cause.
  UPDATE identity.job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.firm_id = firm AND j.id = job AND j.state IN ('queued', 'running');
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
         failures = s.max_failures, crashes = 0, lease_until = NULL, lease_hash = NULL
   WHERE s.id = step_fail.step;
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'job_ended', failed_at = now(), lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (others);
  RETURN 'failed';
END
$$;


ALTER FUNCTION queue.step_fail(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: step_finish(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_finish(step uuid, token bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  is_open boolean;
BEGIN
  IF step IS NULL OR token IS NULL THEN
    RAISE EXCEPTION 'a step ends by its identifier and its token' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id INTO job
    FROM queue.step AS s
   WHERE s.id = step_finish.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  -- The length is asked after the read, which is so the same for whatever is wrong.
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;

  -- One end of a job after the other, each to its commit: the last one counts none left. A
  -- step that is being queued holds the job too, and is there when the count is made.
  SELECT j.state IN ('queued', 'running') INTO STRICT is_open
    FROM identity.job AS j WHERE j.firm_id = firm AND j.id = job
     FOR NO KEY UPDATE;
  DELETE FROM queue.step AS s WHERE s.id = step_finish.step;
  IF NOT is_open THEN
    RETURN 'finished';
  END IF;
  IF EXISTS (SELECT FROM queue.step AS s WHERE s.firm_id = firm AND s.job_id = job) THEN
    UPDATE identity.job AS j SET state = 'running'
     WHERE j.firm_id = firm AND j.id = job AND j.state = 'queued';
    RETURN 'finished';
  END IF;
  UPDATE identity.job AS j SET state = 'done', finished_at = clock_timestamp()
   WHERE j.firm_id = firm AND j.id = job;
  RETURN 'job_done';
END
$$;


ALTER FUNCTION queue.step_finish(step uuid, token bytea) OWNER TO rcm_owner_queue;

--
-- Name: step_hold(uuid, bytea); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_hold(step uuid, hash bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM FROM queue.step AS s
    WHERE s.id = step_hold.step AND s.lease_hash = step_hold.hash AND s.state = 'ready'
      FOR NO KEY UPDATE;
  RETURN FOUND;
END
$$;


ALTER FUNCTION queue.step_hold(step uuid, hash bytea) OWNER TO rcm_owner_queue;

--
-- Name: step_kind; Type: TABLE; Schema: queue; Owner: rcm_owner_tables
--

CREATE TABLE queue.step_kind (
    code text NOT NULL,
    of text NOT NULL,
    class text NOT NULL,
    runtime text NOT NULL,
    role text NOT NULL,
    max_crashes smallint NOT NULL,
    max_failures smallint NOT NULL,
    purpose_from text NOT NULL,
    owner_table text NOT NULL,
    owner_key text NOT NULL,
    release text NOT NULL,
    CONSTRAINT step_kind_class CHECK ((class = ANY (ARRAY['interactive'::text, 'normal'::text, 'bulk'::text, 'import'::text, 'reading'::text]))),
    CONSTRAINT step_kind_code CHECK ((code ~ '^[a-z][a-z0-9_.]{0,62}$'::text)),
    CONSTRAINT step_kind_import CHECK (((class = 'import'::text) = (role = 'import'::text))),
    CONSTRAINT step_kind_max_crashes CHECK (((max_crashes >= 1) AND (max_crashes <= 20))),
    CONSTRAINT step_kind_max_failures CHECK (((max_failures >= 1) AND (max_failures <= 20))),
    CONSTRAINT step_kind_of CHECK ((of = ANY (ARRAY['firm'::text, 'platform'::text]))),
    CONSTRAINT step_kind_of_platform CHECK (((of = 'platform'::text) = (role = 'job_platform'::text))),
    CONSTRAINT step_kind_owner_key CHECK ((owner_key ~ '^[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT step_kind_owner_table CHECK ((owner_table ~ '^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT step_kind_purpose_from CHECK ((purpose_from = ANY (ARRAY['job'::text, 'step'::text]))),
    CONSTRAINT step_kind_purpose_of_platform CHECK (((of = 'firm'::text) OR (purpose_from = 'job'::text))),
    CONSTRAINT step_kind_reading CHECK (((class <> 'reading'::text) OR (runtime <> 'none'::text))),
    CONSTRAINT step_kind_release CHECK ((release ~ '^[0-9a-f]{7,40}$'::text)),
    CONSTRAINT step_kind_role CHECK ((role = ANY (ARRAY['job_interactive'::text, 'job_normal'::text, 'job_platform'::text, 'job_bulk'::text, 'import'::text]))),
    CONSTRAINT step_kind_runtime CHECK ((runtime = ANY (ARRAY['none'::text, 'node'::text, 'python'::text])))
);


ALTER TABLE queue.step_kind OWNER TO rcm_owner_tables;

--
-- Name: step_is_right(text, text, text, uuid, timestamp with time zone, smallint); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_is_right(side text, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN COALESCE(((subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'::text) AND (subject_id IS NOT NULL) AND (due_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (due_at <= (now() + '1 year'::interval)) AND ((priority >= 0) AND (priority <= 9)) AND (EXISTS (SELECT FROM queue.step_kind k WHERE ((k.code = step_is_right.step_kind) AND (k.of = step_is_right.side) AND (k.purpose_from = 'job'::text))))), false);


ALTER FUNCTION queue.step_is_right(side text, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) OWNER TO rcm_owner_queue;

--
-- Name: step_key(text, text, uuid, timestamp with time zone); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone) RETURNS bytea
    LANGUAGE sql STABLE STRICT
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN sha256((((((((int4send(octet_length(convert_to(step_kind, 'UTF8'::name))) || convert_to(step_kind, 'UTF8'::name)) || int4send(octet_length(convert_to(subject_kind, 'UTF8'::name)))) || convert_to(subject_kind, 'UTF8'::name)) || int4send(octet_length(uuid_send(subject_id)))) || uuid_send(subject_id)) || int4send(octet_length(timestamptz_send(due_at)))) || timestamptz_send(due_at)));


ALTER FUNCTION queue.step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone) OWNER TO rcm_owner_queue;

--
-- Name: step_retry(uuid, bytea, integer, boolean); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET plan_cache_mode TO 'force_custom_plan'
    AS $$
DECLARE
  firm uuid;
  job uuid;
  is_last boolean;
BEGIN
  IF step IS NULL OR token IS NULL OR (wait_seconds BETWEEN 0 AND 86400) IS NOT TRUE OR counted IS NULL THEN
    RAISE EXCEPTION 'a step goes back by its identifier and its token, for 0 to 86400 seconds, counted or not'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  firm := platform.scope_firm();
  IF platform.scope_kind() IS DISTINCT FROM 'job' OR firm IS NULL THEN
    RAISE EXCEPTION 'a step ends in the scope of its job' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'a step ends in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT s.job_id, s.failures >= s.max_failures - 1 INTO job, is_last
    FROM queue.step AS s
   WHERE s.id = step_retry.step AND s.firm_id = firm AND s.lease_hash = sha256(token) AND s.state = 'ready'
     FOR NO KEY UPDATE;
  IF NOT FOUND OR octet_length(token) <> 32 THEN
    RETURN 'gone';
  END IF;
  IF counted AND is_last THEN
    RETURN 'used_up';
  END IF;

  -- Locks and writes the job only when this is the first end of a step of it.
  UPDATE identity.job AS j SET state = 'running'
   WHERE j.firm_id = firm AND j.id = job AND j.state = 'queued';
  UPDATE queue.step AS s
     SET failures = s.failures + counted::integer,
         crashes = CASE WHEN counted THEN 0 ELSE greatest(s.crashes - 1, 0) END,
         lease_until = NULL, lease_hash = NULL,
         due_at = clock_timestamp() + make_interval(secs => wait_seconds)
   WHERE s.id = step_retry.step;
  RETURN 'waits';
END
$$;


ALTER FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) OWNER TO rcm_owner_queue;

--
-- Name: steps_used_up(uuid[], uuid[]); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.steps_used_up(firm_steps uuid[], platform_steps uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
         lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (firm_steps);
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
         lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (platform_steps);
END
$$;


ALTER FUNCTION queue.steps_used_up(firm_steps uuid[], platform_steps uuid[]) OWNER TO rcm_owner_queue;

--
-- Name: sweep(integer); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.sweep(n integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET enable_seqscan TO 'off'
    SET enable_sort TO 'off'
    AS $$
DECLARE
  firm_steps uuid[];
  platform_steps uuid[];
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a sweep is of 1 to 1000 steps' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a sweep runs where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a sweep is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT coalesce(array_agg(u.id), '{}') INTO firm_steps
    FROM (SELECT s.id FROM queue.step AS s
           WHERE s.state = 'ready' AND s.crashes = s.max_crashes
             AND (s.lease_until IS NULL OR s.lease_until <= now())
           ORDER BY s.lease_until LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS u;
  SELECT coalesce(array_agg(u.id), '{}') INTO platform_steps
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.state = 'ready' AND s.crashes = s.max_crashes
             AND (s.lease_until IS NULL OR s.lease_until <= now())
           ORDER BY s.lease_until LIMIT n - cardinality(firm_steps) FOR NO KEY UPDATE SKIP LOCKED) AS u;
  PERFORM queue.steps_used_up(firm_steps, platform_steps);
  RETURN cardinality(firm_steps) + cardinality(platform_steps);
END
$$;


ALTER FUNCTION queue.sweep(n integer) OWNER TO rcm_owner_queue;

--
-- Name: take(text, text, text[], integer, integer); Type: FUNCTION; Schema: queue; Owner: rcm_owner_queue
--

CREATE FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer) RETURNS TABLE(id uuid, side text, job uuid, class text, kind text, token bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    SET enable_seqscan TO 'off'
    SET enable_sort TO 'off'
    AS $_$
DECLARE
  -- No firm has this identifier.
  nobody constant uuid := '00000000-0000-0000-0000-000000000000';
  class_key constant integer := array_position('{interactive,normal,bulk,import,reading}'::text[], of_class);
  -- How many steps one call ends: they are of nobody's n, and a take stays short.
  most_ended constant integer := 100;
  still integer := n;
  -- The parties that may get a step, in their turn, and how many more each may run.
  parties uuid[];
  rooms integer[];
  next_parties uuid[];
  next_rooms integer[];
  share integer;
  wanted integer;
  chosen integer;
  handed integer;
  ended integer;
  ended_in_all integer := 0;
  found_step record;
BEGIN
  IF class_key IS NULL
     OR (of_runtime IN ('none', 'node', 'python')) IS NOT TRUE
     OR (cardinality(kinds) BETWEEN 1 AND 200) IS NOT TRUE
     OR EXISTS (SELECT FROM unnest(kinds) AS asked (code)
                 WHERE (asked.code ~ '^[a-z][a-z0-9_.]{0,62}$') IS NOT TRUE)
     OR (n BETWEEN 1 AND 100) IS NOT TRUE
     OR (firm_cap BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a take names a class, a child program, 1 to 200 kinds, 1 to 100 steps and a cap of 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a take runs where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a take is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- One take of a class after the other, to the end of the transaction: two at once would
  -- each count what a firm runs without the steps of the other. 14 is for the take alone.
  PERFORM pg_advisory_xact_lock(14, class_key);

  -- A step runs while its lease does. One whose lease has run out runs as well when its row
  -- cannot be locked: its own transaction is alive and holds it.
  -- Asked first: which kinds each party waits with, and of those the caller can run,
  -- whether one step could be taken now. A party without one is not asked again.
  -- A kind is asked for as a range of one and is in the order, here and below: so only the
  -- index that holds the kinds gives the order, and never one that reads every other kind.
  WITH RECURSIVE
  firms (party, code) AS (
    (SELECT s.firm_id, s.step_kind FROM queue.step AS s
      WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
      ORDER BY s.firm_id, s.step_kind LIMIT 1)
    UNION ALL
    SELECT following.*
      FROM firms AS f
     CROSS JOIN LATERAL (
            SELECT s.firm_id, s.step_kind FROM queue.step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND (s.firm_id, s.step_kind) > (f.party, f.code)
             ORDER BY s.firm_id, s.step_kind LIMIT 1) AS following
  ),
  runs (party, code) AS (
    (SELECT s.concerns, s.step_kind FROM queue.platform_step AS s
      WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
      ORDER BY s.concerns, s.step_kind LIMIT 1)
    UNION ALL
    SELECT following.*
      FROM runs AS r
     CROSS JOIN LATERAL (
            SELECT s.concerns, s.step_kind FROM queue.platform_step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND (s.concerns, s.step_kind) > (r.party, r.code)
             ORDER BY s.concerns, s.step_kind LIMIT 1) AS following
  ),
  waiting (party) AS (
    SELECT f.party FROM firms AS f
     WHERE f.code = ANY (kinds)
       AND (SELECT true FROM queue.step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND s.firm_id = f.party AND s.step_kind BETWEEN f.code AND f.code
               AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
             ORDER BY s.step_kind, s.priority, s.due_at LIMIT 1)
    UNION
    SELECT r.party FROM runs AS r
     WHERE r.code = ANY (kinds)
       AND (SELECT true FROM queue.platform_step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND s.concerns = r.party AND s.step_kind BETWEEN r.code AND r.code
               AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
             ORDER BY s.step_kind, s.priority, s.due_at LIMIT 1)
  ),
  free_steps AS (
    SELECT s.id FROM queue.step AS s
     WHERE s.class = of_class AND s.lease_until <= now()
       FOR NO KEY UPDATE SKIP LOCKED
  ),
  free_platform_steps AS (
    SELECT s.id FROM queue.platform_step AS s
     WHERE s.class = of_class AND s.lease_until <= now()
       FOR NO KEY UPDATE SKIP LOCKED
  ),
  running AS (
    SELECT held.party, count(*)::integer AS steps
      FROM (SELECT s.firm_id AS party FROM queue.step AS s
             WHERE s.class = of_class AND s.lease_until IS NOT NULL
               AND s.id NOT IN (SELECT f.id FROM free_steps AS f)
            UNION ALL
            SELECT s.concerns FROM queue.platform_step AS s
             WHERE s.class = of_class AND s.lease_until IS NOT NULL
               AND s.id NOT IN (SELECT f.id FROM free_platform_steps AS f)) AS held
     GROUP BY held.party
  )
  SELECT array_agg(w.party ORDER BY t.served_at NULLS FIRST, w.party),
         array_agg(firm_cap - coalesce(r.steps, 0) ORDER BY t.served_at NULLS FIRST, w.party)
    INTO parties, rooms
    FROM waiting AS w
    LEFT JOIN running AS r ON r.party = w.party
    LEFT JOIN queue.turn AS t ON t.class = of_class AND coalesce(t.firm_id, nobody) = w.party
   WHERE coalesce(r.steps, 0) < firm_cap;

  -- One step a party in turn. Where everybody can have several, they are read at once: as
  -- many rounds as fit into what is left, and then the rest from the first party on.
  WHILE still > 0 AND cardinality(parties) > 0 LOOP
    share := greatest(still / cardinality(parties), 1);
    next_parties := '{}';
    next_rooms := '{}';
    FOR at IN 1 .. cardinality(parties) LOOP
      EXIT WHEN still = 0;
      wanted := least(share, rooms[at]);
      chosen := 0;
      handed := 0;
      ended := 0;
      -- The kinds that wait for this party are looked up first, and of each the next steps.
      FOR found_step IN
        SELECT ready.*
          FROM (
            SELECT 'firm' AS side, s.*
              FROM (WITH RECURSIVE waiting (code) AS (
                      (SELECT s.step_kind FROM queue.step AS s
                        WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                          AND s.firm_id = parties[at]
                        ORDER BY s.step_kind LIMIT 1)
                      UNION ALL
                      SELECT (SELECT s.step_kind FROM queue.step AS s
                               WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                                 AND s.firm_id = parties[at] AND s.step_kind > w.code
                               ORDER BY s.step_kind LIMIT 1)
                        FROM waiting AS w WHERE w.code IS NOT NULL)
                    SELECT w.code FROM waiting AS w WHERE w.code = ANY (kinds)) AS k
             CROSS JOIN LATERAL (
                    SELECT s.id, s.job_id AS job, s.step_kind, s.crashes, s.max_crashes, s.priority, s.due_at
                      FROM queue.step AS s
                     WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                       AND s.firm_id = parties[at] AND s.step_kind BETWEEN k.code AND k.code
                       AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
                       AND (s.crashes < s.max_crashes OR ended_in_all < most_ended)
                     ORDER BY s.step_kind, s.priority, s.due_at LIMIT wanted
                       FOR NO KEY UPDATE SKIP LOCKED) AS s
            UNION ALL
            SELECT 'platform', s.*
              FROM (WITH RECURSIVE waiting (code) AS (
                      (SELECT s.step_kind FROM queue.platform_step AS s
                        WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                          AND s.concerns = parties[at]
                        ORDER BY s.step_kind LIMIT 1)
                      UNION ALL
                      SELECT (SELECT s.step_kind FROM queue.platform_step AS s
                               WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                                 AND s.concerns = parties[at] AND s.step_kind > w.code
                               ORDER BY s.step_kind LIMIT 1)
                        FROM waiting AS w WHERE w.code IS NOT NULL)
                    SELECT w.code FROM waiting AS w WHERE w.code = ANY (kinds)) AS k
             CROSS JOIN LATERAL (
                    SELECT s.id, s.platform_job_id, s.step_kind, s.crashes, s.max_crashes, s.priority, s.due_at
                      FROM queue.platform_step AS s
                     WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                       AND s.concerns = parties[at] AND s.step_kind BETWEEN k.code AND k.code
                       AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
                       AND (s.crashes < s.max_crashes OR ended_in_all < most_ended)
                     ORDER BY s.step_kind, s.priority, s.due_at LIMIT wanted
                       FOR NO KEY UPDATE SKIP LOCKED) AS s
          ) AS ready
         ORDER BY ready.priority, ready.due_at LIMIT wanted
      LOOP
        chosen := chosen + 1;
        IF found_step.crashes = found_step.max_crashes THEN
          CONTINUE WHEN ended_in_all = most_ended;
          ended := ended + 1;
          ended_in_all := ended_in_all + 1;
          PERFORM queue.steps_used_up(
            CASE WHEN found_step.side = 'firm' THEN ARRAY[found_step.id] END,
            CASE WHEN found_step.side = 'platform' THEN ARRAY[found_step.id] END);
          CONTINUE;
        END IF;
        handed := handed + 1;
        id := found_step.id;
        side := found_step.side;
        job := found_step.job;
        class := of_class;
        kind := found_step.step_kind;
        -- Random bytes of the server's strong source, more than 32 of them: a uuid of this
        -- kind has 122 random bits, and the hash of three has 32 bytes without a pattern.
        token := sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
        IF side = 'firm' THEN
          UPDATE queue.step AS s
             SET crashes = s.crashes + 1, lease_until = clock_timestamp() + queue.lease_time(), lease_hash = sha256(token)
           WHERE s.id = found_step.id;
        ELSE
          UPDATE queue.platform_step AS s
             SET crashes = s.crashes + 1, lease_until = clock_timestamp() + queue.lease_time(), lease_hash = sha256(token)
           WHERE s.id = found_step.id;
        END IF;
        RETURN NEXT;
      END LOOP;
      still := still - handed;
      IF handed + ended > 0 THEN
        INSERT INTO queue.turn AS t (class, firm_id, served_at)
        VALUES (of_class, nullif(parties[at], nobody), clock_timestamp())
        ON CONFLICT ON CONSTRAINT turn_party DO UPDATE SET served_at = excluded.served_at;
      END IF;
      IF chosen = wanted AND handed < rooms[at] THEN
        next_parties := next_parties || parties[at];
        next_rooms := next_rooms || (rooms[at] - handed);
      END IF;
    END LOOP;
    parties := next_parties;
    rooms := next_rooms;
  END LOOP;
END
$_$;


ALTER FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer) OWNER TO rcm_owner_queue;

--
-- Name: action; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.action (
    code text NOT NULL,
    class text NOT NULL,
    detail_keys text[] DEFAULT '{}'::text[] NOT NULL,
    retired boolean DEFAULT false NOT NULL,
    CONSTRAINT action_class_check CHECK ((class = ANY (ARRAY['change'::text, 'view'::text, 'list'::text, 'export'::text, 'other'::text]))),
    CONSTRAINT action_code_check CHECK ((code ~ '^[a-z][a-z0-9_.]{0,62}$'::text)),
    CONSTRAINT action_detail_keys_check CHECK (((array_position(detail_keys, NULL::text) IS NULL) AND ((cardinality(detail_keys) = 0) OR (array_to_string(detail_keys, ','::text) ~ '^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$'::text))))
);


ALTER TABLE audit.action OWNER TO rcm_owner_tables;

--
-- Name: event; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.event (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    practice_identifier uuid,
    occurred_at timestamp with time zone NOT NULL,
    actor_identifier uuid,
    actor_roles text[],
    job_id uuid,
    on_behalf text NOT NULL,
    agent_task_id uuid,
    agent_turn_id uuid,
    instruction_entry_id uuid,
    instruction_entry_hash bytea,
    support_grant_id uuid,
    tool text,
    action text NOT NULL,
    record_type text,
    record_identifier uuid,
    patient_identifier uuid,
    page_number integer,
    outcome text NOT NULL,
    session_id uuid,
    source_address inet,
    country text,
    reason_code text,
    restricted_entry_id uuid,
    restricted_entry_hash bytea,
    record_version_before integer,
    record_version_after integer,
    content_hash bytea,
    second_person_identifier uuid,
    record_count integer,
    record_list uuid,
    part_count integer NOT NULL,
    detail jsonb,
    CONSTRAINT event_actor_roles_check CHECK (((array_position(actor_roles, NULL::text) IS NULL) AND (array_to_string(actor_roles, ','::text) ~ '^[a-z_]{1,40}(,[a-z_]{1,40})*$'::text))),
    CONSTRAINT event_content_hash_check CHECK ((octet_length(content_hash) = 32)),
    CONSTRAINT event_country_check CHECK ((country ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT event_detail_check CHECK (((jsonb_typeof(detail) = 'object'::text) AND (NOT jsonb_path_exists(detail, '$.*[*].type()?(@ == "object" || @ == "array")'::jsonpath)) AND (NOT jsonb_path_exists(detail, '$.*.size()?(@ > 100)'::jsonpath)) AND (NOT jsonb_path_exists(detail, '$.**?(@.type() == "string" && !(@ like_regex "^[A-Za-z0-9_.:+-]{1,64}$"))'::jsonpath)))),
    CONSTRAINT event_detail_size CHECK ((octet_length((detail)::text) <= 16384)),
    CONSTRAINT event_detail_whole_numbers CHECK ((NOT jsonb_path_exists(detail, '$.*[*]?((@ > 9007199254740991 || @ < -9007199254740991) || @.floor() != @)'::jsonpath))),
    CONSTRAINT event_instruction_entry_hash_check CHECK ((octet_length(instruction_entry_hash) = 32)),
    CONSTRAINT event_on_behalf_check CHECK ((on_behalf = ANY (ARRAY['none'::text, 'agent'::text, 'support'::text]))),
    CONSTRAINT event_outcome_check CHECK ((outcome = ANY (ARRAY['done'::text, 'refused'::text, 'failed'::text]))),
    CONSTRAINT event_page_number_check CHECK ((page_number > 0)),
    CONSTRAINT event_part_count_check CHECK ((part_count >= 0)),
    CONSTRAINT event_record_count_check CHECK ((record_count >= 0)),
    CONSTRAINT event_record_version_after_check CHECK ((record_version_after >= 0)),
    CONSTRAINT event_record_version_before_check CHECK ((record_version_before >= 0)),
    CONSTRAINT event_restricted_entry_hash_check CHECK ((octet_length(restricted_entry_hash) = 32)),
    CONSTRAINT event_tool_check CHECK ((tool ~ '^[a-z][a-z0-9_.]{0,62}$'::text))
)
PARTITION BY RANGE (id);

ALTER TABLE ONLY audit.event FORCE ROW LEVEL SECURITY;


ALTER TABLE audit.event OWNER TO rcm_owner_tables;

--
-- Name: event_record; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.event_record (
    event_id uuid NOT NULL,
    "position" integer NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    record_type text NOT NULL,
    record_identifier uuid NOT NULL,
    patient_identifier uuid,
    CONSTRAINT event_record_position_check CHECK (("position" > 0))
)
PARTITION BY RANGE (event_id);

ALTER TABLE ONLY audit.event_record FORCE ROW LEVEL SECURITY;


ALTER TABLE audit.event_record OWNER TO rcm_owner_tables;

--
-- Name: event_unsealed; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.event_unsealed (
    event_id uuid NOT NULL,
    firm_id uuid NOT NULL,
    occurred_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY audit.event_unsealed FORCE ROW LEVEL SECURITY;


ALTER TABLE audit.event_unsealed OWNER TO rcm_owner_tables;

--
-- Name: identity_record; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.identity_record (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    internal_identifier uuid NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid,
    state text NOT NULL,
    erased_at timestamp with time zone,
    CONSTRAINT identity_record_check CHECK (((subject_id IS NULL) = (erased_at IS NOT NULL))),
    CONSTRAINT identity_record_state_check CHECK ((state = ANY (ARRAY['current'::text, 'retained'::text])))
);

ALTER TABLE ONLY audit.identity_record FORCE ROW LEVEL SECURITY;


ALTER TABLE audit.identity_record OWNER TO rcm_owner_tables;

--
-- Name: reason_code; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.reason_code (
    code text NOT NULL,
    CONSTRAINT reason_code_code_check CHECK ((code ~ '^[a-z][a-z0-9_.]{0,62}$'::text))
);


ALTER TABLE audit.reason_code OWNER TO rcm_owner_tables;

--
-- Name: record_type; Type: TABLE; Schema: audit; Owner: rcm_owner_tables
--

CREATE TABLE audit.record_type (
    code text NOT NULL,
    of_practice boolean NOT NULL,
    CONSTRAINT record_type_code_check CHECK ((code ~ '^[a-z][a-z0-9_.]{0,62}$'::text))
);


ALTER TABLE audit.record_type OWNER TO rcm_owner_tables;

--
-- Name: classification_and_link; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.classification_and_link (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid NOT NULL,
    subject text NOT NULL,
    document_kind text,
    claim_id uuid,
    patient_id uuid,
    insurer_id uuid,
    payment_id uuid,
    none_found boolean DEFAULT false NOT NULL,
    confidence numeric(4,3),
    decided_by uuid,
    decided_at timestamp with time zone,
    change_request_id uuid,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT classification_and_link_confidence CHECK (((confidence >= (0)::numeric) AND (confidence <= (1)::numeric))),
    CONSTRAINT classification_and_link_decided CHECK ((num_nonnulls(decided_by, decided_at) =
CASE state
    WHEN 'proposed'::text THEN 0
    ELSE 2
END)),
    CONSTRAINT classification_and_link_document_kind CHECK ((document_kind = ANY (ARRAY['payment_file'::text, 'claim_file'::text, 'spreadsheet'::text, 'clinical_note'::text, 'denial_letter'::text, 'insurer_decision'::text, 'authorization_letter'::text, 'signed_statement'::text, 'patient_consent'::text, 'insurer_reference_document'::text, 'practice_agreement'::text, 'records_request'::text, 'refund_demand'::text, 'platform_document'::text, 'coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text, 'payment_statement'::text, 'patient_payment'::text, 'other'::text]))),
    CONSTRAINT classification_and_link_state CHECK ((state = ANY (ARRAY['proposed'::text, 'confirmed'::text, 'corrected'::text]))),
    CONSTRAINT classification_and_link_subject CHECK ((subject = ANY (ARRAY['kind'::text, 'claim'::text, 'patient'::text, 'insurer'::text, 'payment'::text]))),
    CONSTRAINT classification_and_link_value CHECK (
CASE
    WHEN none_found THEN (num_nonnulls(document_kind, claim_id, patient_id, insurer_id, payment_id) = 0)
    ELSE ((num_nonnulls(document_kind, claim_id, patient_id, insurer_id, payment_id) = 1) AND
    CASE subject
        WHEN 'kind'::text THEN (document_kind IS NOT NULL)
        WHEN 'claim'::text THEN (claim_id IS NOT NULL)
        WHEN 'patient'::text THEN (patient_id IS NOT NULL)
        WHEN 'insurer'::text THEN (insurer_id IS NOT NULL)
        ELSE (payment_id IS NOT NULL)
    END)
END),
    CONSTRAINT classification_and_link_version CHECK ((version > 0))
);

ALTER TABLE ONLY files.classification_and_link FORCE ROW LEVEL SECURITY;


ALTER TABLE files.classification_and_link OWNER TO rcm_owner_tables;

--
-- Name: confirmed_word; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.confirmed_word (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    text_version_id uuid NOT NULL,
    page_id uuid NOT NULL,
    word_identifier integer NOT NULL,
    confirmed_by uuid NOT NULL,
    confirmed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT confirmed_word_word_identifier CHECK ((word_identifier >= 1))
);

ALTER TABLE ONLY files.confirmed_word FORCE ROW LEVEL SECURITY;


ALTER TABLE files.confirmed_word OWNER TO rcm_owner_tables;

--
-- Name: legal_hold; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.legal_hold (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    scope_kind text NOT NULL,
    practice_id uuid,
    part_id uuid,
    copied_from_id uuid,
    reason text,
    set_by uuid NOT NULL,
    set_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    change_request_id uuid,
    cleared_at timestamp with time zone,
    state text NOT NULL,
    CONSTRAINT legal_hold_cleared CHECK (((cleared_at IS NOT NULL) = (state = 'cleared'::text))),
    CONSTRAINT legal_hold_reason CHECK (((length(reason) >= 1) AND (length(reason) <= 500))),
    CONSTRAINT legal_hold_scope CHECK ((((practice_id IS NOT NULL) = (scope_kind = 'practice'::text)) AND ((part_id IS NOT NULL) = (scope_kind = 'document'::text)))),
    CONSTRAINT legal_hold_scope_kind CHECK ((scope_kind = ANY (ARRAY['firm'::text, 'practice'::text, 'document'::text]))),
    CONSTRAINT legal_hold_state CHECK ((state = ANY (ARRAY['active'::text, 'cleared'::text])))
);

ALTER TABLE ONLY files.legal_hold FORCE ROW LEVEL SECURITY;


ALTER TABLE files.legal_hold OWNER TO rcm_owner_tables;

--
-- Name: received_file_live_key; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.received_file_live_key (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    content_hash bytea NOT NULL,
    is_live boolean DEFAULT true NOT NULL,
    CONSTRAINT received_file_live_key_content_hash CHECK ((octet_length(content_hash) = 33))
);

ALTER TABLE ONLY files.received_file_live_key FORCE ROW LEVEL SECURITY;


ALTER TABLE files.received_file_live_key OWNER TO rcm_owner_tables;

--
-- Name: refused_file_record; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.refused_file_record (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    content_hash bytea NOT NULL,
    size bigint NOT NULL,
    reason text NOT NULL,
    refused_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    account_id uuid,
    CONSTRAINT refused_file_record_content_hash CHECK ((octet_length(content_hash) = 33)),
    CONSTRAINT refused_file_record_reason CHECK ((reason = ANY (ARRAY['not_a_kind'::text, 'kind_not_yet_accepted'::text, 'over_limit'::text, 'failed_scan'::text, 'scan_partial'::text, 'scanner_down'::text, 'signatures_old'::text, 'over_plan_limit'::text, 'reader_down'::text, 'worker_failed'::text, 'card_data'::text, 'failed_later_scan'::text, 'confidence_low'::text]))),
    CONSTRAINT refused_file_record_size CHECK (((size >= 1) AND (size <= 209715200)))
);

ALTER TABLE ONLY files.refused_file_record FORCE ROW LEVEL SECURITY;


ALTER TABLE files.refused_file_record OWNER TO rcm_owner_tables;

--
-- Name: removal; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.removal (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid,
    received_file_id uuid,
    reason_code text NOT NULL,
    state_before text NOT NULL,
    removed_by uuid NOT NULL,
    removed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    restored_by uuid,
    restored_at timestamp with time zone,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT removal_of_one CHECK ((num_nonnulls(part_id, received_file_id) = 1)),
    CONSTRAINT removal_reason_code CHECK ((reason_code = ANY (ARRAY['wrong_practice'::text, 'wrong_patient'::text, 'uploaded_by_mistake'::text, 'failed_file_given_up'::text]))),
    CONSTRAINT removal_reason_of_its_own CHECK (((reason_code = 'failed_file_given_up'::text) = (received_file_id IS NOT NULL))),
    CONSTRAINT removal_restored CHECK ((num_nonnulls(restored_by, restored_at) =
CASE state
    WHEN 'restored'::text THEN 2
    ELSE 0
END)),
    CONSTRAINT removal_state CHECK ((state = ANY (ARRAY['hidden'::text, 'restored'::text]))),
    CONSTRAINT removal_state_before CHECK ((state_before = ANY (ARRAY['ready'::text, 'needs_attention'::text, 'failed'::text]))),
    CONSTRAINT removal_version CHECK ((version > 0))
);

ALTER TABLE ONLY files.removal FORCE ROW LEVEL SECURITY;


ALTER TABLE files.removal OWNER TO rcm_owner_tables;

--
-- Name: retention_rule; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.retention_rule (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    document_kind text NOT NULL,
    years integer NOT NULL,
    version_number integer NOT NULL,
    previous_years integer,
    changed_by uuid,
    change_request_id uuid,
    in_force_from timestamp with time zone,
    cancelled_by uuid,
    cancelled_at timestamp with time zone,
    state text NOT NULL,
    CONSTRAINT retention_rule_cancelled CHECK ((num_nonnulls(cancelled_by, cancelled_at) =
CASE state
    WHEN 'cancelled'::text THEN 2
    ELSE 0
END)),
    CONSTRAINT retention_rule_document_kind CHECK ((document_kind = ANY (ARRAY['payment_file'::text, 'claim_file'::text, 'spreadsheet'::text, 'clinical_note'::text, 'denial_letter'::text, 'insurer_decision'::text, 'authorization_letter'::text, 'signed_statement'::text, 'patient_consent'::text, 'insurer_reference_document'::text, 'practice_agreement'::text, 'records_request'::text, 'refund_demand'::text, 'platform_document'::text, 'coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text, 'payment_statement'::text, 'patient_payment'::text, 'other'::text]))),
    CONSTRAINT retention_rule_in_force CHECK (((state <> ALL (ARRAY['in_force'::text, 'replaced'::text])) OR (in_force_from IS NOT NULL))),
    CONSTRAINT retention_rule_previous_years CHECK (((previous_years >= 1) AND (previous_years <= 10))),
    CONSTRAINT retention_rule_state CHECK ((state = ANY (ARRAY['waiting'::text, 'in_force'::text, 'cancelled'::text, 'replaced'::text]))),
    CONSTRAINT retention_rule_version_number CHECK ((version_number > 0)),
    CONSTRAINT retention_rule_years CHECK (((years >= 1) AND (years <= 10)))
);

ALTER TABLE ONLY files.retention_rule FORCE ROW LEVEL SECURITY;


ALTER TABLE files.retention_rule OWNER TO rcm_owner_tables;

--
-- Name: stored_object; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.stored_object (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid DEFAULT platform.scope_firm() NOT NULL,
    practice_id uuid,
    owner_type text NOT NULL,
    owner_id uuid NOT NULL,
    object_token uuid NOT NULL,
    size bigint NOT NULL,
    location text GENERATED ALWAYS AS ((("left"((object_token)::text, 2) || '/'::text) || (object_token)::text)) STORED NOT NULL,
    content_hash bytea NOT NULL,
    key_reference uuid NOT NULL,
    wrapped_by text GENERATED ALWAYS AS (
CASE
    WHEN (practice_id IS NULL) THEN 'firm_key'::text
    ELSE 'practice_key'::text
END) STORED NOT NULL,
    stored_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    last_checked_at timestamp with time zone,
    state text DEFAULT 'stored'::text NOT NULL,
    CONSTRAINT stored_object_content_hash CHECK ((octet_length(content_hash) = 32)),
    CONSTRAINT stored_object_location CHECK ((location ~ '^[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)),
    CONSTRAINT stored_object_owner_type CHECK (((owner_type ~ '^[a-z][a-z0-9_]*$'::text) AND ((length(owner_type) >= 3) AND (length(owner_type) <= 40)))),
    CONSTRAINT stored_object_size CHECK (((size >= 0) AND (size <= '1099511627776'::bigint))),
    CONSTRAINT stored_object_state CHECK ((state = ANY (ARRAY['stored'::text, 'withheld'::text, 'discarded'::text])))
);

ALTER TABLE ONLY files.stored_object FORCE ROW LEVEL SECURITY;


ALTER TABLE files.stored_object OWNER TO rcm_owner_tables;

--
-- Name: text_flag; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.text_flag (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid NOT NULL,
    page_id uuid,
    region jsonb,
    text_version_id uuid,
    flag_kind text NOT NULL,
    raised_by text NOT NULL,
    hit_kind text,
    permitted_patient_id uuid,
    decision text,
    resolved_by uuid,
    resolved_at timestamp with time zone,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT text_flag_decision CHECK ((decision = ANY (ARRAY['split_per_patient'::text, 'covers_one_patient'::text, 'confirmed_against_image'::text]))),
    CONSTRAINT text_flag_flag_kind CHECK ((flag_kind = ANY (ARRAY['hidden_or_differing_text'::text, 'several_patients'::text, 'failed_validation'::text]))),
    CONSTRAINT text_flag_hit_kind CHECK ((hit_kind = ANY (ARRAY['strong_identifier'::text, 'two_weak_identifiers'::text, 'unknown_person'::text, 'not_reliably_readable'::text]))),
    CONSTRAINT text_flag_raised_by CHECK ((raised_by = ANY (ARRAY['page_analysis'::text, 'embedded_text_comparison'::text, 'other_patient_scan'::text, 'validation'::text]))),
    CONSTRAINT text_flag_region CHECK (((region IS NULL) OR (
CASE
    WHEN (jsonb_typeof(region) = 'object'::text) THEN
    CASE
        WHEN (((region - '{left,top,width,height}'::text[]) = '{}'::jsonb) AND (jsonb_typeof((region -> 'left'::text)) = 'number'::text) AND (jsonb_typeof((region -> 'top'::text)) = 'number'::text) AND (jsonb_typeof((region -> 'width'::text)) = 'number'::text) AND (jsonb_typeof((region -> 'height'::text)) = 'number'::text)) THEN ((((region ->> 'left'::text))::numeric >= (0)::numeric) AND ((((region ->> 'left'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((region ->> 'top'::text))::numeric >= (0)::numeric) AND ((((region ->> 'top'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((region ->> 'width'::text))::numeric >= (1)::numeric) AND ((((region ->> 'width'::text))::numeric % (1)::numeric) = (0)::numeric) AND (((region ->> 'height'::text))::numeric >= (1)::numeric) AND ((((region ->> 'height'::text))::numeric % (1)::numeric) = (0)::numeric))
        ELSE NULL::boolean
    END
    ELSE NULL::boolean
END IS TRUE))),
    CONSTRAINT text_flag_resolved CHECK (
CASE state
    WHEN 'resolved'::text THEN ((decision IS NOT NULL) AND (resolved_by IS NOT NULL) AND (resolved_at IS NOT NULL))
    ELSE ((decision IS NULL) AND (resolved_by IS NULL) AND (resolved_at IS NULL))
END),
    CONSTRAINT text_flag_state CHECK ((state = ANY (ARRAY['open'::text, 'resolved'::text])))
);

ALTER TABLE ONLY files.text_flag FORCE ROW LEVEL SECURITY;


ALTER TABLE files.text_flag OWNER TO rcm_owner_tables;

--
-- Name: text_page; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.text_page (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    page_id uuid NOT NULL,
    content_hash bytea NOT NULL,
    object uuid NOT NULL,
    not_read_areas jsonb,
    restricted_kind text,
    is_protected boolean DEFAULT false NOT NULL,
    CONSTRAINT text_page_content_hash CHECK ((octet_length(content_hash) = 33)),
    CONSTRAINT text_page_not_read_areas CHECK (((not_read_areas IS NULL) OR (
CASE
    WHEN (jsonb_typeof(not_read_areas) = 'array'::text) THEN ((jsonb_array_length(not_read_areas) <= 500) AND (jsonb_array_length(not_read_areas) = jsonb_array_length(jsonb_path_query_array(not_read_areas, 'strict $[*]?((((((((@."left" >= 0 && @."left".floor() == @."left") && @."top" >= 0) && @."top".floor() == @."top") && @."width" >= 1) && @."width".floor() == @."width") && @."height" >= 1) && @."height".floor() == @."height") && !(exists (@.keyvalue()?(((@."key" != "left" && @."key" != "top") && @."key" != "width") && @."key" != "height"))))'::jsonpath))))
    ELSE NULL::boolean
END IS TRUE))),
    CONSTRAINT text_page_restricted_kind CHECK ((restricted_kind = ANY (ARRAY['coverage_answer'::text, 'insurer_contract'::text, 'fee_schedule'::text, 'schedule_confirmation'::text])))
);

ALTER TABLE ONLY files.text_page FORCE ROW LEVEL SECURITY;


ALTER TABLE files.text_page OWNER TO rcm_owner_tables;

--
-- Name: text_version; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.text_version (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid NOT NULL,
    version_number integer NOT NULL,
    content_hash bytea NOT NULL,
    made_by text NOT NULL,
    reader_version text NOT NULL,
    corrected_by uuid,
    made_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    previous_id uuid,
    CONSTRAINT text_version_content_hash CHECK ((octet_length(content_hash) = 33)),
    CONSTRAINT text_version_corrected CHECK (((made_by = 'correction'::text) = (corrected_by IS NOT NULL))),
    CONSTRAINT text_version_made_by CHECK ((made_by = ANY (ARRAY['reading'::text, 'correction'::text]))),
    CONSTRAINT text_version_reader_version CHECK (((reader_version ~ '^rd[0-9]+-tess[0-9.]+-eng[0-9a-f]{8}-osd[0-9a-f]{8}$'::text) AND (length(reader_version) <= 40))),
    CONSTRAINT text_version_version_number CHECK ((version_number >= 1))
);

ALTER TABLE ONLY files.text_version FORCE ROW LEVEL SECURITY;


ALTER TABLE files.text_version OWNER TO rcm_owner_tables;

--
-- Name: text_version_page; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.text_version_page (
    text_version_id uuid NOT NULL,
    page_id uuid NOT NULL,
    text_page_id uuid NOT NULL,
    raw_picture_hash bytea NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    CONSTRAINT text_version_page_raw_picture_hash CHECK ((octet_length(raw_picture_hash) = 32))
);

ALTER TABLE ONLY files.text_version_page FORCE ROW LEVEL SECURITY;


ALTER TABLE files.text_version_page OWNER TO rcm_owner_tables;

--
-- Name: text_version_state; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.text_version_state (
    text_version_id uuid NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    part_id uuid NOT NULL,
    state text NOT NULL,
    changed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT text_version_state_state CHECK ((state = ANY (ARRAY['current'::text, 'superseded'::text])))
);

ALTER TABLE ONLY files.text_version_state FORCE ROW LEVEL SECURITY;


ALTER TABLE files.text_version_state OWNER TO rcm_owner_tables;

--
-- Name: ticket; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.ticket (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    ticket_hash bytea NOT NULL,
    account_id uuid NOT NULL,
    session_id uuid,
    part_id uuid NOT NULL,
    file_hash bytea NOT NULL,
    purpose text NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    state text NOT NULL,
    used_at timestamp with time zone,
    CONSTRAINT ticket_file_hash CHECK ((octet_length(file_hash) = 33)),
    CONSTRAINT ticket_purpose CHECK ((purpose = 'single_document'::text)),
    CONSTRAINT ticket_state CHECK ((state = ANY (ARRAY['issued'::text, 'used'::text, 'expired'::text]))),
    CONSTRAINT ticket_ticket_hash CHECK ((octet_length(ticket_hash) = 32)),
    CONSTRAINT ticket_time CHECK ((((expires_at - issued_at) >= '00:00:30'::interval) AND ((expires_at - issued_at) <= '00:02:00'::interval))),
    CONSTRAINT ticket_used CHECK (((state = 'used'::text) = (used_at IS NOT NULL)))
);

ALTER TABLE ONLY files.ticket FORCE ROW LEVEL SECURITY;


ALTER TABLE files.ticket OWNER TO rcm_owner_tables;

--
-- Name: upload; Type: TABLE; Schema: files; Owner: rcm_owner_tables
--

CREATE TABLE files.upload (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid DEFAULT platform.scope_firm() NOT NULL,
    account_id uuid DEFAULT platform.scope_account() NOT NULL,
    practice_id uuid NOT NULL,
    declared_size bigint NOT NULL,
    bytes_stored bigint DEFAULT 0 NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone GENERATED ALWAYS AS ((((started_at AT TIME ZONE 'UTC'::text) + '24:00:00'::interval) AT TIME ZONE 'UTC'::text)) STORED NOT NULL,
    received_file_id uuid,
    state text DEFAULT 'open'::text NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT upload_bytes_stored CHECK (((bytes_stored >= 0) AND (bytes_stored <= declared_size))),
    CONSTRAINT upload_declared_size CHECK (((declared_size >= 1) AND (declared_size <= 209715200))),
    CONSTRAINT upload_ended_at CHECK (((state = 'open'::text) = (ended_at IS NULL))),
    CONSTRAINT upload_received_file CHECK (((state = 'complete'::text) = (received_file_id IS NOT NULL))),
    CONSTRAINT upload_state CHECK ((state = ANY (ARRAY['open'::text, 'complete'::text, 'expired'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY files.upload FORCE ROW LEVEL SECURITY;


ALTER TABLE files.upload OWNER TO rcm_owner_tables;

--
-- Name: account; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.account (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    kind text NOT NULL,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT account_kind_check CHECK ((kind = ANY (ARRAY['firm_user'::text, 'client_user'::text, 'restoration'::text]))),
    CONSTRAINT account_state_check CHECK ((state = ANY (ARRAY['active'::text, 'suspended'::text, 'disabled'::text, 'frozen'::text, 'deactivated'::text]))),
    CONSTRAINT account_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.account FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.account OWNER TO rcm_owner_tables;

--
-- Name: firm; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.firm (
    id uuid DEFAULT uuidv7() NOT NULL,
    state text NOT NULL,
    restricted_administration boolean,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    time_zone text,
    idle_limit_minutes smallint DEFAULT 15 NOT NULL,
    CONSTRAINT firm_check CHECK (((state = 'closed'::text) = (restricted_administration IS NULL))),
    CONSTRAINT firm_idle_limit_minutes CHECK (((idle_limit_minutes >= 5) AND (idle_limit_minutes <= 30))),
    CONSTRAINT firm_state_check CHECK ((state = ANY (ARRAY['setup'::text, 'active'::text, 'suspended_contract'::text, 'suspended_security'::text, 'leaving'::text, 'closed'::text]))),
    CONSTRAINT firm_time_zone CHECK ((time_zone = ANY (ARRAY['America/New_York'::text, 'America/Chicago'::text, 'America/Denver'::text, 'America/Phoenix'::text, 'America/Los_Angeles'::text, 'America/Anchorage'::text, 'Pacific/Honolulu'::text]))),
    CONSTRAINT firm_time_zone_while_open CHECK (((time_zone IS NOT NULL) OR (state = 'closed'::text))),
    CONSTRAINT firm_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.firm FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.firm OWNER TO rcm_owner_tables;

--
-- Name: job; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.job (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    started_by uuid NOT NULL,
    purpose text NOT NULL,
    all_practices boolean NOT NULL,
    practice_count integer NOT NULL,
    practices_resolved boolean NOT NULL,
    step text,
    progress jsonb,
    state text NOT NULL,
    end_cause text,
    finished_at timestamp with time zone,
    takes_over_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_created_at CHECK (((created_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (created_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT job_end_cause CHECK ((end_cause = ANY (ARRAY['user_gone'::text, 'right_gone'::text, 'practice_archived'::text, 'import_reversed'::text, 'firm_closed'::text]))),
    CONSTRAINT job_end_cause_of_stopped CHECK (((state = 'stopped'::text) = (end_cause IS NOT NULL))),
    CONSTRAINT job_finished CHECK (((state = ANY (ARRAY['done'::text, 'failed'::text, 'stopped'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT job_finished_at CHECK (((finished_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (finished_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT job_practice_count CHECK (((practice_count >= 0) AND (practice_count <= 100000))),
    CONSTRAINT job_progress CHECK (((jsonb_typeof(progress) = 'object'::text) AND (octet_length((progress)::text) <= 4000) AND (NOT jsonb_path_exists(progress, 'strict $.*?(@.type() != "number" && @.type() != "object")'::jsonpath)) AND (NOT jsonb_path_exists(progress, 'strict $.*?(@.type() == "object").*?(@.type() != "number")'::jsonpath)) AND (NOT jsonb_path_exists(progress, 'strict $.keyvalue()?(!(@."key" like_regex "^[a-z][a-z0-9_]{0,62}$"))'::jsonpath)) AND (NOT jsonb_path_exists(progress, 'strict $.*?(@.type() == "object").keyvalue()?(!(@."key" like_regex "^[a-z][a-z0-9_]{0,62}$"))'::jsonpath)))),
    CONSTRAINT job_purpose CHECK (((purpose ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'::text) AND (purpose !~ '__'::text) AND (length(purpose) <= 63))),
    CONSTRAINT job_state CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'done'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT job_step CHECK (((length(step) >= 1) AND (length(step) <= 80))),
    CONSTRAINT job_takes_over_itself CHECK ((takes_over_id <> id))
);

ALTER TABLE ONLY identity.job FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.job OWNER TO rcm_owner_tables;

--
-- Name: job_practice; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.job_practice (
    firm_id uuid NOT NULL,
    job_id uuid NOT NULL,
    practice_id uuid NOT NULL
);

ALTER TABLE ONLY identity.job_practice FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.job_practice OWNER TO rcm_owner_tables;

--
-- Name: location_setting; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.location_setting (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    level text NOT NULL,
    practice_id uuid,
    matter text NOT NULL,
    allowed boolean NOT NULL,
    state text NOT NULL,
    in_force_from timestamp with time zone DEFAULT now() NOT NULL,
    version integer NOT NULL,
    CONSTRAINT location_setting_check CHECK (((level = 'practice'::text) = (practice_id IS NOT NULL))),
    CONSTRAINT location_setting_check1 CHECK (((matter = 'viewing'::text) OR (level = 'practice'::text))),
    CONSTRAINT location_setting_level_check CHECK ((level = ANY (ARRAY['firm'::text, 'practice'::text]))),
    CONSTRAINT location_setting_matter_check CHECK ((matter = ANY (ARRAY['viewing'::text, 'release_and_save'::text]))),
    CONSTRAINT location_setting_state_check CHECK ((state = ANY (ARRAY['in_force'::text, 'replaced'::text]))),
    CONSTRAINT location_setting_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.location_setting FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.location_setting OWNER TO rcm_owner_tables;

--
-- Name: passkey; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.passkey (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    credential_identifier text NOT NULL,
    public_key bytea NOT NULL,
    authenticator_model text,
    signature_count bigint NOT NULL,
    transports text[] NOT NULL,
    backup_eligible boolean NOT NULL,
    backup_state boolean NOT NULL,
    enrolled_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    device_name text,
    last_used_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT passkey_authenticator_model CHECK ((authenticator_model ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)),
    CONSTRAINT passkey_backup CHECK ((backup_eligible OR (NOT backup_state))),
    CONSTRAINT passkey_credential_identifier CHECK (((credential_identifier ~ '^[A-Za-z0-9_-]+$'::text) AND (length(credential_identifier) <= 1400))),
    CONSTRAINT passkey_device_name CHECK (((length(device_name) >= 1) AND (length(device_name) <= 100))),
    CONSTRAINT passkey_public_key CHECK (((octet_length(public_key) >= 1) AND (octet_length(public_key) <= 1024))),
    CONSTRAINT passkey_signature_count CHECK ((signature_count >= 0)),
    CONSTRAINT passkey_transports CHECK ((transports <@ ARRAY['ble'::text, 'cable'::text, 'hybrid'::text, 'internal'::text, 'nfc'::text, 'smart-card'::text, 'usb'::text])),
    CONSTRAINT passkey_version CHECK ((version > 0))
);

ALTER TABLE ONLY identity.passkey FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.passkey OWNER TO rcm_owner_tables;

--
-- Name: permission; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.permission (
    id uuid DEFAULT uuidv7() NOT NULL,
    name text NOT NULL,
    allows text NOT NULL,
    permission_group text NOT NULL,
    data_class text NOT NULL,
    grantable text NOT NULL,
    widest_scope text,
    agent boolean NOT NULL,
    release text NOT NULL,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    second_person boolean DEFAULT false NOT NULL,
    CONSTRAINT permission_allows_check CHECK ((length(allows) <= 600)),
    CONSTRAINT permission_data_class_check CHECK ((length(data_class) <= 10)),
    CONSTRAINT permission_grantable_check CHECK ((grantable = ANY (ARRAY['yes'::text, 'role_only'::text, 'no'::text]))),
    CONSTRAINT permission_permission_group_check CHECK ((permission_group = ANY (ARRAY['own'::text, 'read'::text, 'work'::text, 'quality'::text, 'approval'::text, 'take_out'::text, 'settings'::text, 'administration'::text, 'compliance'::text, 'client'::text, 'operator'::text]))),
    CONSTRAINT permission_release_check CHECK ((length(release) <= 40)),
    CONSTRAINT permission_state_check CHECK ((state = ANY (ARRAY['in_force'::text, 'replaced'::text, 'withdrawn'::text]))),
    CONSTRAINT permission_version_check CHECK ((version > 0)),
    CONSTRAINT permission_widest_scope_check CHECK ((widest_scope = ANY (ARRAY['own'::text, 'team'::text, 'assigned'::text, 'firm'::text])))
);


ALTER TABLE identity.permission OWNER TO rcm_owner_tables;

--
-- Name: permission_key; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.permission_key (
    name text NOT NULL,
    permission_group text NOT NULL,
    CONSTRAINT permission_key_name_check CHECK (((name ~ '^[a-z][a-z_]*(\.[a-z_]+)+$'::text) AND (length(name) <= 80))),
    CONSTRAINT permission_key_permission_group_check CHECK ((permission_group = ANY (ARRAY['own'::text, 'read'::text, 'work'::text, 'quality'::text, 'approval'::text, 'take_out'::text, 'settings'::text, 'administration'::text, 'compliance'::text, 'client'::text, 'operator'::text])))
);


ALTER TABLE identity.permission_key OWNER TO rcm_owner_tables;

--
-- Name: platform_job; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.platform_job (
    id uuid DEFAULT uuidv7() NOT NULL,
    purpose text NOT NULL,
    run_key bytea NOT NULL,
    concerned_firm_id uuid,
    step text,
    state text NOT NULL,
    recurring boolean NOT NULL,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    concerns uuid GENERATED ALWAYS AS (COALESCE(concerned_firm_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED NOT NULL,
    CONSTRAINT platform_job_concerned_firm CHECK ((concerned_firm_id <> '00000000-0000-0000-0000-000000000000'::uuid)),
    CONSTRAINT platform_job_created_at CHECK (((created_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (created_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_job_finished CHECK (((state = ANY (ARRAY['done'::text, 'failed'::text, 'stopped'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT platform_job_finished_at CHECK (((finished_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (finished_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_job_purpose CHECK ((purpose = ANY (ARRAY['find_due_jobs'::text, 'audit_sealing'::text, 'identity_expiry'::text, 'notices_and_timers'::text, 'module_expiries'::text, 'summaries_and_money_check'::text, 'count_affected_claims'::text, 'deletion'::text, 'reapply_deletions'::text, 'rescan_files'::text, 'metering'::text, 'health_check'::text]))),
    CONSTRAINT platform_job_run_key CHECK ((octet_length(run_key) = 32)),
    CONSTRAINT platform_job_state CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'done'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT platform_job_step CHECK (((length(step) >= 1) AND (length(step) <= 80)))
);

ALTER TABLE ONLY identity.platform_job FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.platform_job OWNER TO rcm_owner_tables;

--
-- Name: practice; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.practice (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    state text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT practice_state_check CHECK ((state = ANY (ARRAY['setup'::text, 'active'::text, 'archived'::text, 'deleting'::text]))),
    CONSTRAINT practice_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.practice FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.practice OWNER TO rcm_owner_tables;

--
-- Name: practice_assignment; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.practice_assignment (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    account_kind text DEFAULT 'firm_user'::text NOT NULL,
    all_practices boolean NOT NULL,
    practice_id uuid,
    state text NOT NULL,
    given_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    given_by uuid,
    CONSTRAINT practice_assignment_account_kind_check CHECK ((account_kind = 'firm_user'::text)),
    CONSTRAINT practice_assignment_check CHECK ((all_practices = (practice_id IS NULL))),
    CONSTRAINT practice_assignment_check1 CHECK (((state = 'ended'::text) = (ended_at IS NOT NULL))),
    CONSTRAINT practice_assignment_given_by_another CHECK ((given_by IS DISTINCT FROM account_id)),
    CONSTRAINT practice_assignment_state_check CHECK ((state = ANY (ARRAY['in_force'::text, 'ended'::text]))),
    CONSTRAINT practice_assignment_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.practice_assignment FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.practice_assignment OWNER TO rcm_owner_tables;

--
-- Name: role; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.role (
    id uuid DEFAULT uuidv7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    version integer NOT NULL,
    release text NOT NULL,
    state text NOT NULL,
    CONSTRAINT role_name_check CHECK ((length(name) <= 80)),
    CONSTRAINT role_release_check CHECK ((length(release) <= 40)),
    CONSTRAINT role_state_check CHECK ((state = ANY (ARRAY['in_force'::text, 'replaced'::text, 'withdrawn'::text]))),
    CONSTRAINT role_version_check CHECK ((version > 0))
);


ALTER TABLE identity.role OWNER TO rcm_owner_tables;

--
-- Name: role_grant; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.role_grant (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    account_kind text NOT NULL,
    role_code text NOT NULL,
    role_side text NOT NULL,
    state text NOT NULL,
    given_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    given_by uuid,
    catalogue_release text,
    CONSTRAINT role_grant_account_kind_check CHECK ((account_kind = ANY (ARRAY['firm_user'::text, 'client_user'::text]))),
    CONSTRAINT role_grant_catalogue_release CHECK ((length(catalogue_release) <= 40)),
    CONSTRAINT role_grant_check CHECK (((role_side = 'firm'::text) = (account_kind = 'firm_user'::text))),
    CONSTRAINT role_grant_check1 CHECK (((state = 'ended'::text) = (ended_at IS NOT NULL))),
    CONSTRAINT role_grant_given_by_another CHECK ((given_by IS DISTINCT FROM account_id)),
    CONSTRAINT role_grant_role_side_check CHECK ((role_side = ANY (ARRAY['firm'::text, 'client'::text]))),
    CONSTRAINT role_grant_state_check CHECK ((state = ANY (ARRAY['in_force'::text, 'ended'::text]))),
    CONSTRAINT role_grant_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY identity.role_grant FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.role_grant OWNER TO rcm_owner_tables;

--
-- Name: role_key; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.role_key (
    code text NOT NULL,
    side text NOT NULL,
    CONSTRAINT role_key_code_check CHECK (((code ~ '^[a-z_]+$'::text) AND (length(code) <= 40))),
    CONSTRAINT role_key_side_check CHECK ((side = ANY (ARRAY['firm'::text, 'client'::text, 'operator'::text])))
);


ALTER TABLE identity.role_key OWNER TO rcm_owner_tables;

--
-- Name: role_permission; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.role_permission (
    role_id uuid NOT NULL,
    permission_id uuid NOT NULL,
    scope_mark text NOT NULL,
    second_person boolean NOT NULL,
    CONSTRAINT role_permission_scope_mark_check CHECK ((scope_mark = ANY (ARRAY['own'::text, 'team'::text, 'assigned'::text, 'assigned_listed_kinds'::text, 'firm'::text, 'platform'::text, 'support_grant'::text, 'emergency_grant'::text, 'manager_preset'::text])))
);


ALTER TABLE identity.role_permission OWNER TO rcm_owner_tables;

--
-- Name: session; Type: TABLE; Schema: identity; Owner: rcm_owner_tables
--

CREATE TABLE identity.session (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    identifier_hash bytea NOT NULL,
    started_at timestamp with time zone NOT NULL,
    last_activity_at timestamp with time zone NOT NULL,
    last_authenticated_at timestamp with time zone NOT NULL,
    state text NOT NULL,
    ended_at timestamp with time zone,
    sign_in_method text,
    source_address inet,
    device_type text,
    device_hash bytea,
    approximate_location text,
    end_cause text,
    CONSTRAINT session_approximate_location CHECK ((length(approximate_location) <= 120)),
    CONSTRAINT session_cause_of_its_end CHECK (((state = 'ended'::text) = (end_cause IS NOT NULL))),
    CONSTRAINT session_check CHECK (((state = 'ended'::text) = (ended_at IS NOT NULL))),
    CONSTRAINT session_check1 CHECK ((isfinite(started_at) AND isfinite(last_activity_at) AND (last_activity_at >= started_at))),
    CONSTRAINT session_device_hash CHECK ((length(device_hash) = 32)),
    CONSTRAINT session_device_type CHECK ((device_type = ANY (ARRAY['desktop'::text, 'phone'::text, 'tablet'::text, 'unknown'::text]))),
    CONSTRAINT session_end_cause CHECK ((end_cause = ANY (ARRAY['signed_out'::text, 'ended_by_self'::text, 'ended_by_administrator'::text, 'idle_limit'::text, 'absolute_limit'::text, 'credential_change'::text, 'account_suspended'::text, 'account_deactivated'::text, 'operator_end'::text, 'before_causes'::text, 'signed_in_again'::text]))),
    CONSTRAINT session_identifier_hash_check CHECK ((length(identifier_hash) = 32)),
    CONSTRAINT session_sign_in_method CHECK ((sign_in_method = ANY (ARRAY['passkey'::text, 'password_and_factor'::text, 'recovery'::text]))),
    CONSTRAINT session_state_check CHECK ((state = ANY (ARRAY['active'::text, 'ended'::text])))
);

ALTER TABLE ONLY identity.session FORCE ROW LEVEL SECURITY;


ALTER TABLE identity.session OWNER TO rcm_owner_tables;

--
-- Name: delivery; Type: TABLE; Schema: notice; Owner: rcm_owner_tables
--

CREATE TABLE notice.delivery (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    notification_id uuid NOT NULL,
    account_id uuid NOT NULL,
    rule_no smallint NOT NULL,
    channel text DEFAULT 'in_app'::text NOT NULL,
    queued_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    opened_at timestamp with time zone,
    state text DEFAULT 'listed'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT delivery_channel CHECK ((channel = 'in_app'::text)),
    CONSTRAINT delivery_opened CHECK (((state = 'opened'::text) = (opened_at IS NOT NULL))),
    CONSTRAINT delivery_rule_no CHECK (((rule_no >= 1) AND (rule_no <= 20))),
    CONSTRAINT delivery_state CHECK ((state = ANY (ARRAY['listed'::text, 'opened'::text]))),
    CONSTRAINT delivery_version CHECK ((version > 0))
);

ALTER TABLE ONLY notice.delivery FORCE ROW LEVEL SECURITY;


ALTER TABLE notice.delivery OWNER TO rcm_owner_tables;

--
-- Name: kind_recipient; Type: TABLE; Schema: notice; Owner: rcm_owner_tables
--

CREATE TABLE notice.kind_recipient (
    id uuid DEFAULT uuidv7() NOT NULL,
    kind_code text NOT NULL,
    rule_no smallint NOT NULL,
    recipient text NOT NULL,
    release text NOT NULL,
    state text NOT NULL,
    CONSTRAINT kind_recipient_kind_code CHECK ((kind_code ~ '^NT-[0-9]{2,3}$'::text)),
    CONSTRAINT kind_recipient_recipient CHECK ((recipient = ANY (ARRAY['user'::text, 'other_firm_administrators'::text, 'firm_administrators'::text, 'compliance_reviewers'::text]))),
    CONSTRAINT kind_recipient_release CHECK ((release ~ '^[0-9a-f]{7,40}$'::text)),
    CONSTRAINT kind_recipient_rule_no CHECK (((rule_no >= 1) AND (rule_no <= 20))),
    CONSTRAINT kind_recipient_state CHECK ((state = ANY (ARRAY['in_force'::text, 'withdrawn'::text])))
);


ALTER TABLE notice.kind_recipient OWNER TO rcm_owner_tables;

--
-- Name: notification; Type: TABLE; Schema: notice; Owner: rcm_owner_tables
--

CREATE TABLE notice.notification (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    practice_id uuid,
    kind_code text NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid NOT NULL,
    event_count integer NOT NULL,
    event_date date,
    source_key text NOT NULL,
    raised_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    state text DEFAULT 'raised'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    CONSTRAINT notification_event_count CHECK ((event_count > 0)),
    CONSTRAINT notification_kind_code CHECK ((kind_code ~ '^NT-[0-9]{2,3}$'::text)),
    CONSTRAINT notification_source_key CHECK (((length(source_key) >= 1) AND (length(source_key) <= 120))),
    CONSTRAINT notification_state CHECK ((state = ANY (ARRAY['raised'::text, 'delivered'::text, 'closed'::text, 'expired'::text]))),
    CONSTRAINT notification_subject_type CHECK (((subject_type ~ '^[a-z][a-z0-9_]*$'::text) AND ((length(subject_type) >= 3) AND (length(subject_type) <= 40)))),
    CONSTRAINT notification_version CHECK ((version > 0))
);

ALTER TABLE ONLY notice.notification FORCE ROW LEVEL SECURITY;


ALTER TABLE notice.notification OWNER TO rcm_owner_tables;

--
-- Name: operation; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.operation (
    name text NOT NULL,
    permissions text[] NOT NULL,
    agent_tool_kind text,
    release text NOT NULL,
    proof text,
    second_person text,
    CONSTRAINT operation_agent_tool_kind CHECK ((agent_tool_kind = ANY (ARRAY['read'::text, 'light_change'::text, 'work_change'::text]))),
    CONSTRAINT operation_name CHECK (((name ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'::text) AND (name !~ '__'::text) AND (length(name) <= 63))),
    CONSTRAINT operation_permissions CHECK (((cardinality(permissions) <= 10) AND ((cardinality(permissions) = 0) OR ((array_to_string(permissions, ','::text) ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+(,[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+)*$'::text) AND (cardinality(string_to_array(array_to_string(permissions, ','::text), ','::text)) = cardinality(permissions)) AND (array_to_string(permissions, ','::text) !~ '(^|,)([^,]+),(.*,)?\2(,|$)'::text))))),
    CONSTRAINT operation_proof CHECK ((proof = 'none'::text)),
    CONSTRAINT operation_release CHECK ((release ~ '^[0-9a-f]{7,40}$'::text)),
    CONSTRAINT operation_second_person CHECK ((second_person = 'none'::text))
);


ALTER TABLE platform.operation OWNER TO rcm_owner_tables;

--
-- Name: operator_table; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.operator_table (
    code text NOT NULL,
    milestone integer NOT NULL,
    source text NOT NULL,
    review_months integer NOT NULL,
    used_by text NOT NULL,
    CONSTRAINT operator_table_code CHECK ((code ~ '^[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT operator_table_milestone CHECK (((milestone >= 1) AND (milestone <= 9))),
    CONSTRAINT operator_table_review CHECK (((review_months >= 1) AND (review_months <= 60))),
    CONSTRAINT operator_table_source CHECK (((length(source) >= 1) AND (length(source) <= 200))),
    CONSTRAINT operator_table_used_by CHECK (((length(used_by) >= 1) AND (length(used_by) <= 200)))
);


ALTER TABLE platform.operator_table OWNER TO rcm_owner_tables;

--
-- Name: request_key; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.request_key (
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    key_hash bytea NOT NULL,
    operation text NOT NULL,
    input_hash bytea NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT request_key_input_hash_check CHECK ((octet_length(input_hash) = 32)),
    CONSTRAINT request_key_key_hash_check CHECK ((octet_length(key_hash) = 32)),
    CONSTRAINT request_key_operation_check CHECK (((operation ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'::text) AND (length(operation) <= 80)))
);

ALTER TABLE ONLY platform.request_key FORCE ROW LEVEL SECURITY;


ALTER TABLE platform.request_key OWNER TO rcm_owner_tables;

--
-- Name: request_key_outcome; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.request_key_outcome (
    firm_id uuid NOT NULL,
    account_id uuid NOT NULL,
    key_hash bytea NOT NULL,
    outcome text NOT NULL,
    made jsonb NOT NULL,
    settled_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT request_key_outcome_made_check CHECK (((jsonb_typeof(made) = 'object'::text) AND (octet_length((made)::text) <= 4096))),
    CONSTRAINT request_key_outcome_outcome_check CHECK ((outcome ~ '^[a-z_]{1,40}$'::text))
);

ALTER TABLE ONLY platform.request_key_outcome FORCE ROW LEVEL SECURITY;


ALTER TABLE platform.request_key_outcome OWNER TO rcm_owner_tables;

--
-- Name: schema_migration; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.schema_migration (
    name text NOT NULL,
    sha256 text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE platform.schema_migration OWNER TO rcm_owner_tables;

--
-- Name: scope_key; Type: TABLE; Schema: platform; Owner: rcm_owner_scope
--

CREATE TABLE platform.scope_key (
    id uuid DEFAULT uuidv7() NOT NULL,
    inner_pad bytea NOT NULL,
    outer_pad bytea NOT NULL,
    made_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT scope_key_pads CHECK (((octet_length(inner_pad) = 64) AND (octet_length(outer_pad) = 64)))
);


ALTER TABLE platform.scope_key OWNER TO rcm_owner_scope;

--
-- Name: TABLE scope_key; Type: COMMENT; Schema: platform; Owner: rcm_owner_scope
--

COMMENT ON TABLE platform.scope_key IS 'The key that signs a scope, as the two pads of HMAC-SHA-256. Only the functions of its owner read it';


--
-- Name: platform_step; Type: TABLE; Schema: queue; Owner: rcm_owner_tables
--

CREATE TABLE queue.platform_step (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid,
    platform_job_id uuid NOT NULL,
    class text NOT NULL,
    runtime text NOT NULL,
    step_kind text NOT NULL,
    subject_kind text NOT NULL,
    subject_id uuid NOT NULL,
    step_key bytea NOT NULL,
    priority smallint NOT NULL,
    due_at timestamp with time zone NOT NULL,
    enqueued_at timestamp with time zone DEFAULT now() NOT NULL,
    crashes smallint NOT NULL,
    failures smallint NOT NULL,
    max_crashes smallint NOT NULL,
    max_failures smallint NOT NULL,
    lease_until timestamp with time zone,
    lease_hash bytea,
    state text NOT NULL,
    failed_code text,
    failed_at timestamp with time zone,
    concerns uuid GENERATED ALWAYS AS (COALESCE(firm_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED NOT NULL,
    waits_kind text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN step_kind
    ELSE NULL::text
END) STORED,
    waits_of text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN 'platform'::text
    ELSE NULL::text
END) STORED,
    waits_from text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN 'job'::text
    ELSE NULL::text
END) STORED,
    CONSTRAINT platform_step_class CHECK ((class = ANY (ARRAY['interactive'::text, 'normal'::text, 'bulk'::text, 'import'::text, 'reading'::text]))),
    CONSTRAINT platform_step_crashes CHECK (((crashes >= 0) AND (crashes <= max_crashes))),
    CONSTRAINT platform_step_due_at CHECK (((due_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (due_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_step_enqueued_at CHECK (((enqueued_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (enqueued_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_step_failed_at CHECK (((failed_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (failed_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_step_failed_code CHECK ((failed_code ~ '^[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT platform_step_failed_code_listed CHECK ((failed_code = ANY (ARRAY['crashes_used_up'::text, 'failures_used_up'::text, 'job_ended'::text, 'cancelled'::text]))),
    CONSTRAINT platform_step_failed_with_code CHECK (((state = 'failed'::text) = (failed_code IS NOT NULL))),
    CONSTRAINT platform_step_failed_with_instant CHECK (((state = 'failed'::text) = (failed_at IS NOT NULL))),
    CONSTRAINT platform_step_failed_without_lease CHECK (((state = 'ready'::text) OR (lease_until IS NULL))),
    CONSTRAINT platform_step_failures CHECK (((failures >= 0) AND (failures <= max_failures))),
    CONSTRAINT platform_step_firm CHECK ((firm_id <> '00000000-0000-0000-0000-000000000000'::uuid)),
    CONSTRAINT platform_step_lease CHECK (((lease_until IS NULL) = (lease_hash IS NULL))),
    CONSTRAINT platform_step_lease_hash CHECK ((octet_length(lease_hash) = 32)),
    CONSTRAINT platform_step_lease_until CHECK (((lease_until >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (lease_until < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT platform_step_max_crashes CHECK (((max_crashes >= 1) AND (max_crashes <= 20))),
    CONSTRAINT platform_step_max_failures CHECK (((max_failures >= 1) AND (max_failures <= 20))),
    CONSTRAINT platform_step_priority CHECK (((priority >= 0) AND (priority <= 9))),
    CONSTRAINT platform_step_runtime CHECK ((runtime = ANY (ARRAY['none'::text, 'node'::text, 'python'::text]))),
    CONSTRAINT platform_step_state CHECK ((state = ANY (ARRAY['ready'::text, 'failed'::text]))),
    CONSTRAINT platform_step_step_key CHECK ((octet_length(step_key) = 32)),
    CONSTRAINT platform_step_step_kind CHECK ((step_kind ~ '^[a-z][a-z0-9_.]{0,62}$'::text)),
    CONSTRAINT platform_step_subject_kind CHECK ((subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'::text))
);

ALTER TABLE ONLY queue.platform_step FORCE ROW LEVEL SECURITY;


ALTER TABLE queue.platform_step OWNER TO rcm_owner_tables;

--
-- Name: step; Type: TABLE; Schema: queue; Owner: rcm_owner_tables
--

CREATE TABLE queue.step (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    job_id uuid NOT NULL,
    class text NOT NULL,
    runtime text NOT NULL,
    step_kind text NOT NULL,
    purpose text,
    subject_kind text NOT NULL,
    subject_id uuid NOT NULL,
    step_key bytea NOT NULL,
    priority smallint NOT NULL,
    due_at timestamp with time zone NOT NULL,
    enqueued_at timestamp with time zone DEFAULT now() NOT NULL,
    crashes smallint NOT NULL,
    failures smallint NOT NULL,
    max_crashes smallint NOT NULL,
    max_failures smallint NOT NULL,
    lease_until timestamp with time zone,
    lease_hash bytea,
    state text NOT NULL,
    failed_code text,
    failed_at timestamp with time zone,
    waits_kind text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN step_kind
    ELSE NULL::text
END) STORED,
    waits_of text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN 'firm'::text
    ELSE NULL::text
END) STORED,
    waits_from text GENERATED ALWAYS AS (
CASE
    WHEN (state = 'ready'::text) THEN
    CASE
        WHEN (purpose IS NULL) THEN 'job'::text
        ELSE 'step'::text
    END
    ELSE NULL::text
END) STORED,
    CONSTRAINT step_class CHECK ((class = ANY (ARRAY['interactive'::text, 'normal'::text, 'bulk'::text, 'import'::text, 'reading'::text]))),
    CONSTRAINT step_crashes CHECK (((crashes >= 0) AND (crashes <= max_crashes))),
    CONSTRAINT step_due_at CHECK (((due_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (due_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT step_enqueued_at CHECK (((enqueued_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (enqueued_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT step_failed_at CHECK (((failed_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (failed_at < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT step_failed_code CHECK ((failed_code ~ '^[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT step_failed_code_listed CHECK ((failed_code = ANY (ARRAY['crashes_used_up'::text, 'failures_used_up'::text, 'job_ended'::text, 'cancelled'::text]))),
    CONSTRAINT step_failed_with_code CHECK (((state = 'failed'::text) = (failed_code IS NOT NULL))),
    CONSTRAINT step_failed_with_instant CHECK (((state = 'failed'::text) = (failed_at IS NOT NULL))),
    CONSTRAINT step_failed_without_lease CHECK (((state = 'ready'::text) OR (lease_until IS NULL))),
    CONSTRAINT step_failures CHECK (((failures >= 0) AND (failures <= max_failures))),
    CONSTRAINT step_lease CHECK (((lease_until IS NULL) = (lease_hash IS NULL))),
    CONSTRAINT step_lease_hash CHECK ((octet_length(lease_hash) = 32)),
    CONSTRAINT step_lease_until CHECK (((lease_until >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (lease_until < '2100-01-01 00:00:00+00'::timestamp with time zone))),
    CONSTRAINT step_max_crashes CHECK (((max_crashes >= 1) AND (max_crashes <= 20))),
    CONSTRAINT step_max_failures CHECK (((max_failures >= 1) AND (max_failures <= 20))),
    CONSTRAINT step_priority CHECK (((priority >= 0) AND (priority <= 9))),
    CONSTRAINT step_purpose CHECK (((purpose ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'::text) AND (purpose !~ '__'::text) AND (length(purpose) <= 63))),
    CONSTRAINT step_runtime CHECK ((runtime = ANY (ARRAY['none'::text, 'node'::text, 'python'::text]))),
    CONSTRAINT step_state CHECK ((state = ANY (ARRAY['ready'::text, 'failed'::text]))),
    CONSTRAINT step_step_key CHECK ((octet_length(step_key) = 32)),
    CONSTRAINT step_step_kind CHECK ((step_kind ~ '^[a-z][a-z0-9_.]{0,62}$'::text)),
    CONSTRAINT step_subject_kind CHECK ((subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'::text))
);

ALTER TABLE ONLY queue.step FORCE ROW LEVEL SECURITY;


ALTER TABLE queue.step OWNER TO rcm_owner_tables;

--
-- Name: turn; Type: TABLE; Schema: queue; Owner: rcm_owner_tables
--

CREATE TABLE queue.turn (
    class text NOT NULL,
    firm_id uuid,
    served_at timestamp with time zone NOT NULL,
    id uuid DEFAULT uuidv7() NOT NULL,
    CONSTRAINT turn_class CHECK ((class = ANY (ARRAY['interactive'::text, 'normal'::text, 'bulk'::text, 'import'::text, 'reading'::text]))),
    CONSTRAINT turn_served_at CHECK (((served_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (served_at < '2100-01-01 00:00:00+00'::timestamp with time zone)))
);

ALTER TABLE ONLY queue.turn FORCE ROW LEVEL SECURITY;


ALTER TABLE queue.turn OWNER TO rcm_owner_tables;

--
-- Name: setting; Type: TABLE; Schema: settings; Owner: rcm_owner_tables
--

CREATE TABLE settings.setting (
    id uuid DEFAULT uuidv7() NOT NULL,
    firm_id uuid NOT NULL,
    key text NOT NULL,
    practice_id uuid,
    value text NOT NULL,
    version integer NOT NULL,
    replaced_version integer NOT NULL,
    weakens boolean NOT NULL,
    reason text NOT NULL,
    written_by text DEFAULT 'person'::text NOT NULL,
    set_by uuid DEFAULT platform.scope_account(),
    in_force_from timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    target uuid GENERATED ALWAYS AS (COALESCE(practice_id, firm_id)) STORED NOT NULL,
    previous integer GENERATED ALWAYS AS (NULLIF((version - 1), 0)) STORED,
    CONSTRAINT setting_key CHECK (((key ~ '^[a-z][a-z0-9_.]*$'::text) AND ((length(key) >= 3) AND (length(key) <= 100)))),
    CONSTRAINT setting_reason CHECK (((length(reason) >= 1) AND (length(reason) <= 1000))),
    CONSTRAINT setting_replaced_version CHECK ((replaced_version = (version - 1))),
    CONSTRAINT setting_set_by CHECK (((written_by = 'person'::text) = (set_by IS NOT NULL))),
    CONSTRAINT setting_value CHECK (((length(value) >= 1) AND (length(value) <= 2000))),
    CONSTRAINT setting_version_number CHECK (((version >= 1) AND (version <= 1000000))),
    CONSTRAINT setting_written_by CHECK ((written_by = ANY (ARRAY['person'::text, 'release'::text])))
);

ALTER TABLE ONLY settings.setting FORCE ROW LEVEL SECURITY;


ALTER TABLE settings.setting OWNER TO rcm_owner_tables;

--
-- Name: challenge; Type: TABLE; Schema: short; Owner: rcm_owner_tables
--

CREATE TABLE short.challenge (
    id uuid DEFAULT uuidv7() NOT NULL,
    kind text NOT NULL,
    value_hash bytea NOT NULL,
    pre_session_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    spent_by uuid,
    CONSTRAINT challenge_kind CHECK ((kind = ANY (ARRAY['passkey_sign_in'::text, 'approval'::text, 'sign_on_request'::text, 'sign_on_response'::text]))),
    CONSTRAINT challenge_pre_session_hash CHECK ((octet_length(pre_session_hash) = 32)),
    CONSTRAINT challenge_value_hash CHECK ((octet_length(value_hash) = 32))
);

ALTER TABLE ONLY short.challenge FORCE ROW LEVEL SECURITY;


ALTER TABLE short.challenge OWNER TO rcm_owner_tables;

--
-- Name: action action_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.action
    ADD CONSTRAINT action_pkey PRIMARY KEY (code);


--
-- Name: event event_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.event
    ADD CONSTRAINT event_pkey PRIMARY KEY (id);


--
-- Name: event_record event_record_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.event_record
    ADD CONSTRAINT event_record_pkey PRIMARY KEY (firm_id, event_id, "position");


--
-- Name: event_unsealed event_unsealed_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.event_unsealed
    ADD CONSTRAINT event_unsealed_pkey PRIMARY KEY (firm_id, event_id);


--
-- Name: identity_record identity_record_firm_id_internal_identifier_key; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.identity_record
    ADD CONSTRAINT identity_record_firm_id_internal_identifier_key UNIQUE (firm_id, internal_identifier);


--
-- Name: identity_record identity_record_firm_id_subject_type_subject_id_key; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.identity_record
    ADD CONSTRAINT identity_record_firm_id_subject_type_subject_id_key UNIQUE (firm_id, subject_type, subject_id);


--
-- Name: identity_record identity_record_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.identity_record
    ADD CONSTRAINT identity_record_pkey PRIMARY KEY (id);


--
-- Name: reason_code reason_code_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.reason_code
    ADD CONSTRAINT reason_code_pkey PRIMARY KEY (code);


--
-- Name: record_type record_type_pkey; Type: CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.record_type
    ADD CONSTRAINT record_type_pkey PRIMARY KEY (code);


--
-- Name: classification_and_link classification_and_link_claim_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_claim_once UNIQUE (firm_id, part_id, claim_id);


--
-- Name: classification_and_link classification_and_link_payment_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_payment_once UNIQUE (firm_id, part_id, payment_id);


--
-- Name: classification_and_link classification_and_link_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_pkey PRIMARY KEY (id);


--
-- Name: confirmed_word confirmed_word_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_once UNIQUE (firm_id, text_version_id, page_id, word_identifier);


--
-- Name: confirmed_word confirmed_word_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_pkey PRIMARY KEY (id);


--
-- Name: legal_hold legal_hold_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_of_firm UNIQUE (firm_id, id);


--
-- Name: legal_hold legal_hold_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_pkey PRIMARY KEY (id);


--
-- Name: page_mask page_mask_in_force_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_in_force_once EXCLUDE USING btree (firm_id WITH =, page_id WITH =, COALESCE(area, '"whole"'::jsonb) WITH =) WHERE ((state = 'in_force'::text)) DEFERRABLE;


--
-- Name: page_mask page_mask_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_of_firm UNIQUE (firm_id, id);


--
-- Name: page_mask page_mask_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_pkey PRIMARY KEY (id);


--
-- Name: page page_masked_image_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_masked_image_once UNIQUE (firm_id, masked_image);


--
-- Name: page page_number_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_number_once UNIQUE (firm_id, part_id, part_page_number);


--
-- Name: page page_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_of_firm UNIQUE (firm_id, id);


--
-- Name: page page_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_pkey PRIMARY KEY (id);


--
-- Name: part part_object_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_object_once UNIQUE (firm_id, object);


--
-- Name: part part_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_of_firm UNIQUE (firm_id, id);


--
-- Name: part part_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_pkey PRIMARY KEY (id);


--
-- Name: part part_token_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_token_once UNIQUE (firm_id, token);


--
-- Name: received_file_live_key received_file_live_key_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file_live_key
    ADD CONSTRAINT received_file_live_key_of_firm UNIQUE (firm_id, id);


--
-- Name: received_file_live_key received_file_live_key_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file_live_key
    ADD CONSTRAINT received_file_live_key_pkey PRIMARY KEY (id);


--
-- Name: received_file received_file_object_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_object_once UNIQUE (firm_id, object);


--
-- Name: received_file received_file_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_pkey PRIMARY KEY (id);


--
-- Name: received_file received_file_receipt_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_receipt_once UNIQUE (firm_id, receipt_id);


--
-- Name: refused_file_record refused_file_record_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.refused_file_record
    ADD CONSTRAINT refused_file_record_pkey PRIMARY KEY (id);


--
-- Name: removal removal_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.removal
    ADD CONSTRAINT removal_pkey PRIMARY KEY (id);


--
-- Name: retention_rule retention_rule_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.retention_rule
    ADD CONSTRAINT retention_rule_pkey PRIMARY KEY (id);


--
-- Name: retention_rule retention_rule_version_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.retention_rule
    ADD CONSTRAINT retention_rule_version_once UNIQUE (firm_id, document_kind, version_number);


--
-- Name: stored_object stored_object_key_reference; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_key_reference UNIQUE (firm_id, key_reference);


--
-- Name: stored_object stored_object_location_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_location_once UNIQUE (firm_id, location);


--
-- Name: stored_object stored_object_object_token; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_object_token UNIQUE (firm_id, object_token);


--
-- Name: stored_object stored_object_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_pkey PRIMARY KEY (id);


--
-- Name: text_flag text_flag_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_pkey PRIMARY KEY (id);


--
-- Name: text_page text_page_object_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_object_once UNIQUE (firm_id, object);


--
-- Name: text_page text_page_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_of_firm UNIQUE (firm_id, id);


--
-- Name: text_page text_page_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_pkey PRIMARY KEY (id);


--
-- Name: text_version text_version_number_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_number_once UNIQUE (firm_id, part_id, version_number);


--
-- Name: text_version text_version_of_firm; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_of_firm UNIQUE (firm_id, id);


--
-- Name: text_version_page text_version_page_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_pkey PRIMARY KEY (firm_id, text_version_id, page_id);


--
-- Name: text_version text_version_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_pkey PRIMARY KEY (id);


--
-- Name: text_version_state text_version_state_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_state
    ADD CONSTRAINT text_version_state_pkey PRIMARY KEY (firm_id, text_version_id);


--
-- Name: ticket ticket_hash_once; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_hash_once UNIQUE (firm_id, ticket_hash);


--
-- Name: ticket ticket_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_pkey PRIMARY KEY (id);


--
-- Name: upload upload_pkey; Type: CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.upload
    ADD CONSTRAINT upload_pkey PRIMARY KEY (id);


--
-- Name: account account_firm_id_id_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.account
    ADD CONSTRAINT account_firm_id_id_key UNIQUE (firm_id, id);


--
-- Name: account account_firm_id_id_kind_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.account
    ADD CONSTRAINT account_firm_id_id_kind_key UNIQUE (firm_id, id, kind);


--
-- Name: account account_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);


--
-- Name: firm firm_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.firm
    ADD CONSTRAINT firm_pkey PRIMARY KEY (id);


--
-- Name: invitation invitation_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_pkey PRIMARY KEY (id);


--
-- Name: invitation invitation_token; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_token UNIQUE (token_hash, firm_id);


--
-- Name: job job_firm_id_id_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job
    ADD CONSTRAINT job_firm_id_id_key UNIQUE (firm_id, id);


--
-- Name: job job_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job
    ADD CONSTRAINT job_pkey PRIMARY KEY (id);


--
-- Name: job_practice job_practice_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job_practice
    ADD CONSTRAINT job_practice_pkey PRIMARY KEY (firm_id, job_id, practice_id);


--
-- Name: location_setting location_setting_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.location_setting
    ADD CONSTRAINT location_setting_pkey PRIMARY KEY (id);


--
-- Name: passkey passkey_once; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.passkey
    ADD CONSTRAINT passkey_once UNIQUE (credential_identifier, firm_id);


--
-- Name: passkey passkey_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.passkey
    ADD CONSTRAINT passkey_pkey PRIMARY KEY (id);


--
-- Name: permission_key permission_key_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.permission_key
    ADD CONSTRAINT permission_key_pkey PRIMARY KEY (name);


--
-- Name: permission permission_name_version_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.permission
    ADD CONSTRAINT permission_name_version_key UNIQUE (name, version);


--
-- Name: permission permission_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.permission
    ADD CONSTRAINT permission_pkey PRIMARY KEY (id);


--
-- Name: platform_job platform_job_id_concerns_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.platform_job
    ADD CONSTRAINT platform_job_id_concerns_key UNIQUE (id, concerns);


--
-- Name: platform_job platform_job_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.platform_job
    ADD CONSTRAINT platform_job_pkey PRIMARY KEY (id);


--
-- Name: platform_job platform_job_run_key_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.platform_job
    ADD CONSTRAINT platform_job_run_key_key UNIQUE (run_key);


--
-- Name: practice_assignment practice_assignment_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice_assignment
    ADD CONSTRAINT practice_assignment_pkey PRIMARY KEY (id);


--
-- Name: practice practice_firm_id_id_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice
    ADD CONSTRAINT practice_firm_id_id_key UNIQUE (firm_id, id);


--
-- Name: practice practice_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice
    ADD CONSTRAINT practice_pkey PRIMARY KEY (id);


--
-- Name: role role_code_version_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role
    ADD CONSTRAINT role_code_version_key UNIQUE (code, version);


--
-- Name: role_grant role_grant_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_grant
    ADD CONSTRAINT role_grant_pkey PRIMARY KEY (id);


--
-- Name: role_key role_key_code_side_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_key
    ADD CONSTRAINT role_key_code_side_key UNIQUE (code, side);


--
-- Name: role_key role_key_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_key
    ADD CONSTRAINT role_key_pkey PRIMARY KEY (code);


--
-- Name: role_permission role_permission_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_permission
    ADD CONSTRAINT role_permission_pkey PRIMARY KEY (role_id, permission_id);


--
-- Name: role role_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role
    ADD CONSTRAINT role_pkey PRIMARY KEY (id);


--
-- Name: session session_identifier_hash_firm_id_key; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_identifier_hash_firm_id_key UNIQUE (identifier_hash, firm_id);


--
-- Name: session session_pkey; Type: CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);


--
-- Name: delivery delivery_once; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.delivery
    ADD CONSTRAINT delivery_once UNIQUE (firm_id, notification_id, account_id, channel);


--
-- Name: delivery delivery_pkey; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.delivery
    ADD CONSTRAINT delivery_pkey PRIMARY KEY (id);


--
-- Name: kind_recipient kind_recipient_pkey; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.kind_recipient
    ADD CONSTRAINT kind_recipient_pkey PRIMARY KEY (id);


--
-- Name: notification notification_of_firm; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.notification
    ADD CONSTRAINT notification_of_firm UNIQUE (firm_id, id);


--
-- Name: notification notification_once; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.notification
    ADD CONSTRAINT notification_once UNIQUE (firm_id, kind_code, source_key);


--
-- Name: notification notification_pkey; Type: CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.notification
    ADD CONSTRAINT notification_pkey PRIMARY KEY (id);


--
-- Name: holiday_list_day holiday_list_day_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list_day
    ADD CONSTRAINT holiday_list_day_pkey PRIMARY KEY (holiday_list, observed_on);


--
-- Name: holiday_list holiday_list_operator_table_version_item_key_key; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list
    ADD CONSTRAINT holiday_list_operator_table_version_item_key_key UNIQUE (operator_table_version, item_key);


--
-- Name: holiday_list holiday_list_operator_table_version_year_key; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list
    ADD CONSTRAINT holiday_list_operator_table_version_year_key UNIQUE (operator_table_version, year);


--
-- Name: holiday_list holiday_list_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list
    ADD CONSTRAINT holiday_list_pkey PRIMARY KEY (id);


--
-- Name: operation operation_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operation
    ADD CONSTRAINT operation_pkey PRIMARY KEY (name);


--
-- Name: operator_table operator_table_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operator_table
    ADD CONSTRAINT operator_table_pkey PRIMARY KEY (code);


--
-- Name: operator_table_version operator_table_version_id_operator_table_key; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operator_table_version
    ADD CONSTRAINT operator_table_version_id_operator_table_key UNIQUE (id, operator_table);


--
-- Name: operator_table_version operator_table_version_operator_table_version_key; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operator_table_version
    ADD CONSTRAINT operator_table_version_operator_table_version_key UNIQUE (operator_table, version);


--
-- Name: operator_table_version operator_table_version_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operator_table_version
    ADD CONSTRAINT operator_table_version_pkey PRIMARY KEY (id);


--
-- Name: request_key_outcome request_key_outcome_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.request_key_outcome
    ADD CONSTRAINT request_key_outcome_pkey PRIMARY KEY (firm_id, account_id, key_hash);


--
-- Name: request_key request_key_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.request_key
    ADD CONSTRAINT request_key_pkey PRIMARY KEY (firm_id, account_id, key_hash);


--
-- Name: schema_migration schema_migration_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.schema_migration
    ADD CONSTRAINT schema_migration_pkey PRIMARY KEY (name);


--
-- Name: scope_key scope_key_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_scope
--

ALTER TABLE ONLY platform.scope_key
    ADD CONSTRAINT scope_key_pkey PRIMARY KEY (id);


--
-- Name: platform_step platform_step_key_of_job; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.platform_step
    ADD CONSTRAINT platform_step_key_of_job UNIQUE NULLS NOT DISTINCT (platform_job_id, firm_id, step_key);


--
-- Name: platform_step platform_step_pkey; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.platform_step
    ADD CONSTRAINT platform_step_pkey PRIMARY KEY (id);


--
-- Name: step step_key_of_job; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step
    ADD CONSTRAINT step_key_of_job UNIQUE (firm_id, job_id, step_key);


--
-- Name: step_kind step_kind_held; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step_kind
    ADD CONSTRAINT step_kind_held UNIQUE (code, of, purpose_from);


--
-- Name: step_kind step_kind_pkey; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step_kind
    ADD CONSTRAINT step_kind_pkey PRIMARY KEY (code);


--
-- Name: step step_pkey; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step
    ADD CONSTRAINT step_pkey PRIMARY KEY (id);


--
-- Name: turn turn_party; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.turn
    ADD CONSTRAINT turn_party UNIQUE NULLS NOT DISTINCT (class, firm_id);


--
-- Name: turn turn_pkey; Type: CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.turn
    ADD CONSTRAINT turn_pkey PRIMARY KEY (id);


--
-- Name: setting setting_pkey; Type: CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_pkey PRIMARY KEY (id);


--
-- Name: setting setting_version; Type: CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_version UNIQUE (firm_id, key, target, version);


--
-- Name: challenge challenge_once; Type: CONSTRAINT; Schema: short; Owner: rcm_owner_tables
--

ALTER TABLE ONLY short.challenge
    ADD CONSTRAINT challenge_once UNIQUE (value_hash);


--
-- Name: challenge challenge_pkey; Type: CONSTRAINT; Schema: short; Owner: rcm_owner_tables
--

ALTER TABLE ONLY short.challenge
    ADD CONSTRAINT challenge_pkey PRIMARY KEY (id);


--
-- Name: challenge challenge_spent_by; Type: CONSTRAINT; Schema: short; Owner: rcm_owner_tables
--

ALTER TABLE ONLY short.challenge
    ADD CONSTRAINT challenge_spent_by UNIQUE (spent_by);


--
-- Name: classification_and_link_subject_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX classification_and_link_subject_once ON files.classification_and_link USING btree (firm_id, part_id, subject) WHERE (subject = ANY (ARRAY['kind'::text, 'patient'::text, 'insurer'::text]));


--
-- Name: legal_hold_active; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX legal_hold_active ON files.legal_hold USING btree (firm_id, part_id) WHERE (state = 'active'::text);


--
-- Name: page_mask_of_change_request; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX page_mask_of_change_request ON files.page_mask USING btree (firm_id, change_request_id);


--
-- Name: page_mask_of_page; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX page_mask_of_page ON files.page_mask USING btree (firm_id, page_id) WHERE (state <> 'replaced'::text);


--
-- Name: page_mask_replaced; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX page_mask_replaced ON files.page_mask USING btree (firm_id, replaces_id);


--
-- Name: page_of_received_file; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX page_of_received_file ON files.page USING btree (firm_id, received_file_id);


--
-- Name: part_by_retention; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX part_by_retention ON files.part USING btree (firm_id, state, retention_start);


--
-- Name: part_number_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX part_number_once ON files.part USING btree (firm_id, received_file_id, number) WHERE (received_file_id IS NOT NULL);


--
-- Name: part_of_receipt; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX part_of_receipt ON files.part USING btree (firm_id, receipt_id);


--
-- Name: part_with_practice; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX part_with_practice ON files.part USING btree (firm_id, id, practice_id);


--
-- Name: received_file_earlier; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX received_file_earlier ON files.received_file USING btree (firm_id, earlier_receipt_id) WHERE (earlier_receipt_id IS NOT NULL);


--
-- Name: received_file_live_key_ended; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX received_file_live_key_ended ON files.received_file_live_key USING btree (firm_id, content_hash) WHERE (NOT is_live);


--
-- Name: received_file_live_key_live; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX received_file_live_key_live ON files.received_file_live_key USING btree (firm_id, content_hash) WHERE is_live;


--
-- Name: received_file_of_firm; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX received_file_of_firm ON files.received_file USING btree (firm_id, id);


--
-- Name: received_file_upload_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX received_file_upload_once ON files.received_file USING btree (firm_id, upload_id) WHERE (upload_id IS NOT NULL);


--
-- Name: removal_hidden_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX removal_hidden_once ON files.removal USING btree (firm_id, part_id) WHERE (state = 'hidden'::text);


--
-- Name: retention_rule_in_force_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX retention_rule_in_force_once ON files.retention_rule USING btree (firm_id, document_kind) WHERE (state = 'in_force'::text);


--
-- Name: stored_object_of_firm; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX stored_object_of_firm ON files.stored_object USING btree (firm_id, id);


--
-- Name: text_flag_of_page; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX text_flag_of_page ON files.text_flag USING btree (firm_id, page_id);


--
-- Name: text_flag_open_of_part; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX text_flag_open_of_part ON files.text_flag USING btree (firm_id, part_id) WHERE (state = 'open'::text);


--
-- Name: text_page_of_page; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX text_page_of_page ON files.text_page USING btree (firm_id, page_id);


--
-- Name: text_version_page_of_page; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX text_version_page_of_page ON files.text_version_page USING btree (firm_id, page_id);


--
-- Name: text_version_page_of_text; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX text_version_page_of_text ON files.text_version_page USING btree (firm_id, text_page_id);


--
-- Name: text_version_state_current_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX text_version_state_current_once ON files.text_version_state USING btree (firm_id, part_id) WHERE (state = 'current'::text);


--
-- Name: ticket_of_account; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX ticket_of_account ON files.ticket USING btree (firm_id, account_id, issued_at);


--
-- Name: upload_open; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE INDEX upload_open ON files.upload USING btree (firm_id) WHERE (state = 'open'::text);


--
-- Name: upload_received_file_once; Type: INDEX; Schema: files; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX upload_received_file_once ON files.upload USING btree (firm_id, received_file_id) WHERE (received_file_id IS NOT NULL);


--
-- Name: invitation_inviter_open; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX invitation_inviter_open ON identity.invitation USING btree (firm_id, invited_by) WHERE (state = ANY (ARRAY['pending'::text, 'sent_again'::text]));


--
-- Name: invitation_made; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX invitation_made ON identity.invitation USING btree (firm_id, invited_at);


--
-- Name: invitation_open; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX invitation_open ON identity.invitation USING btree (firm_id, email_address) WHERE (state = ANY (ARRAY['pending'::text, 'sent_again'::text]));


--
-- Name: job_practice_of_practice; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX job_practice_of_practice ON identity.job_practice USING btree (firm_id, practice_id);


--
-- Name: job_taken_over; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX job_taken_over ON identity.job USING btree (firm_id, takes_over_id) WHERE (takes_over_id IS NOT NULL);


--
-- Name: job_under_way; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX job_under_way ON identity.job USING btree (state, id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text]));


--
-- Name: location_setting_in_force; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX location_setting_in_force ON identity.location_setting USING btree (firm_id, level, practice_id, matter) NULLS NOT DISTINCT WHERE (state = 'in_force'::text);


--
-- Name: permission_in_force; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX permission_in_force ON identity.permission USING btree (name) WHERE (state = 'in_force'::text);


--
-- Name: platform_job_under_way; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX platform_job_under_way ON identity.platform_job USING btree (state, id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text]));


--
-- Name: practice_assignment_all; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX practice_assignment_all ON identity.practice_assignment USING btree (firm_id, account_id) WHERE ((state = 'in_force'::text) AND all_practices);


--
-- Name: practice_assignment_named; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX practice_assignment_named ON identity.practice_assignment USING btree (firm_id, account_id, practice_id) WHERE ((state = 'in_force'::text) AND (NOT all_practices));


--
-- Name: role_grant_in_force; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX role_grant_in_force ON identity.role_grant USING btree (firm_id, account_id, role_code) WHERE (state = 'in_force'::text);


--
-- Name: role_in_force; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX role_in_force ON identity.role USING btree (code) WHERE (state = 'in_force'::text);


--
-- Name: session_active; Type: INDEX; Schema: identity; Owner: rcm_owner_tables
--

CREATE INDEX session_active ON identity.session USING btree (firm_id, account_id) WHERE (state = 'active'::text);


--
-- Name: delivery_of_reader; Type: INDEX; Schema: notice; Owner: rcm_owner_tables
--

CREATE INDEX delivery_of_reader ON notice.delivery USING btree (firm_id, account_id, queued_at DESC, id DESC) WHERE (channel = 'in_app'::text);


--
-- Name: delivery_unopened; Type: INDEX; Schema: notice; Owner: rcm_owner_tables
--

CREATE INDEX delivery_unopened ON notice.delivery USING btree (firm_id, account_id, queued_at) WHERE ((channel = 'in_app'::text) AND (state = 'listed'::text));


--
-- Name: kind_recipient_in_force; Type: INDEX; Schema: notice; Owner: rcm_owner_tables
--

CREATE UNIQUE INDEX kind_recipient_in_force ON notice.kind_recipient USING btree (kind_code, rule_no, recipient) WHERE (state = 'in_force'::text);


--
-- Name: operator_table_version_answers; Type: INDEX; Schema: platform; Owner: rcm_owner_tables
--

CREATE INDEX operator_table_version_answers ON platform.operator_table_version USING btree (operator_table, covers_from DESC NULLS LAST, version DESC) WHERE (state = 'released'::text);


--
-- Name: request_key_by_time; Type: INDEX; Schema: platform; Owner: rcm_owner_tables
--

CREATE INDEX request_key_by_time ON platform.request_key USING btree (firm_id, account_id, created_at);


--
-- Name: platform_step_failed; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_failed ON queue.platform_step USING btree (platform_job_id) WHERE (state = 'failed'::text);


--
-- Name: platform_step_leased; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_leased ON queue.platform_step USING btree (class, lease_until) WHERE (lease_until IS NOT NULL);


--
-- Name: platform_step_next; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_next ON queue.platform_step USING btree (class, runtime, concerns, step_kind, priority, due_at) WHERE (state = 'ready'::text);


--
-- Name: platform_step_ready; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_ready ON queue.platform_step USING btree (class, runtime, firm_id, priority, due_at) WHERE (state = 'ready'::text);


--
-- Name: platform_step_used_up; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_used_up ON queue.platform_step USING btree (lease_until) WHERE ((state = 'ready'::text) AND (crashes = max_crashes));


--
-- Name: platform_step_waiting; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX platform_step_waiting ON queue.platform_step USING btree (waits_kind, waits_of, waits_from) WHERE (waits_kind IS NOT NULL);


--
-- Name: step_failed; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_failed ON queue.step USING btree (firm_id, job_id) WHERE (state = 'failed'::text);


--
-- Name: step_leased; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_leased ON queue.step USING btree (class, lease_until) WHERE (lease_until IS NOT NULL);


--
-- Name: step_next; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_next ON queue.step USING btree (class, runtime, firm_id, step_kind, priority, due_at) WHERE (state = 'ready'::text);


--
-- Name: step_ready; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_ready ON queue.step USING btree (class, runtime, firm_id, priority, due_at) WHERE (state = 'ready'::text);


--
-- Name: step_used_up; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_used_up ON queue.step USING btree (lease_until) WHERE ((state = 'ready'::text) AND (crashes = max_crashes));


--
-- Name: step_waiting; Type: INDEX; Schema: queue; Owner: rcm_owner_tables
--

CREATE INDEX step_waiting ON queue.step USING btree (waits_kind, waits_of, waits_from) WHERE (waits_kind IS NOT NULL);


--
-- Name: challenge_by_expiry; Type: INDEX; Schema: short; Owner: rcm_owner_tables
--

CREATE INDEX challenge_by_expiry ON short.challenge USING btree (expires_at);


--
-- Name: action action_never_emptied; Type: TRIGGER; Schema: audit; Owner: rcm_owner_tables
--

CREATE TRIGGER action_never_emptied BEFORE TRUNCATE ON audit.action FOR EACH STATEMENT EXECUTE FUNCTION platform.audit_action_kept();


--
-- Name: action action_only_grows; Type: TRIGGER; Schema: audit; Owner: rcm_owner_tables
--

CREATE TRIGGER action_only_grows BEFORE DELETE OR UPDATE ON audit.action FOR EACH ROW EXECUTE FUNCTION platform.audit_action_kept();


--
-- Name: legal_hold hold_guard; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER hold_guard BEFORE INSERT OR DELETE OR UPDATE ON files.legal_hold FOR EACH ROW EXECUTE FUNCTION files.hold_guard();


--
-- Name: part kind_guard; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER kind_guard BEFORE UPDATE OF document_kind, restricted_kind ON files.part FOR EACH ROW EXECUTE FUNCTION files.kind_guard();


--
-- Name: page_mask page_mask_guard; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER page_mask_guard BEFORE INSERT OR UPDATE ON files.page_mask FOR EACH ROW EXECUTE FUNCTION files.page_mask_guard();


--
-- Name: retention_rule retention_guard; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER retention_guard BEFORE INSERT OR DELETE OR UPDATE ON files.retention_rule FOR EACH ROW EXECUTE FUNCTION files.retention_guard();


--
-- Name: retention_rule retention_in_force; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE CONSTRAINT TRIGGER retention_in_force AFTER UPDATE ON files.retention_rule DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.state = 'in_force'::text)) EXECUTE FUNCTION files.retention_in_force();


--
-- Name: stored_object stored_object_state_guard; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER stored_object_state_guard BEFORE UPDATE ON files.stored_object FOR EACH ROW EXECUTE FUNCTION files.stored_object_state_guard();


--
-- Name: text_version text_version_in_force; Type: TRIGGER; Schema: files; Owner: rcm_owner_tables
--

CREATE TRIGGER text_version_in_force AFTER INSERT ON files.text_version FOR EACH ROW EXECUTE FUNCTION files.text_version_in_force();


--
-- Name: job job_kept; Type: TRIGGER; Schema: identity; Owner: rcm_owner_tables
--

CREATE TRIGGER job_kept BEFORE UPDATE ON identity.job FOR EACH ROW EXECUTE FUNCTION platform.job_kept();


--
-- Name: job job_opened; Type: TRIGGER; Schema: identity; Owner: rcm_owner_tables
--

CREATE TRIGGER job_opened BEFORE INSERT ON identity.job FOR EACH ROW EXECUTE FUNCTION platform.job_opened();


--
-- Name: job_practice job_practice_added; Type: TRIGGER; Schema: identity; Owner: rcm_owner_tables
--

CREATE TRIGGER job_practice_added BEFORE INSERT ON identity.job_practice FOR EACH ROW EXECUTE FUNCTION platform.job_practice_added();


--
-- Name: job_practice job_practice_kept; Type: TRIGGER; Schema: identity; Owner: rcm_owner_tables
--

CREATE TRIGGER job_practice_kept BEFORE UPDATE ON identity.job_practice FOR EACH ROW EXECUTE FUNCTION platform.job_practice_kept();


--
-- Name: platform_job platform_job_kept; Type: TRIGGER; Schema: identity; Owner: rcm_owner_tables
--

CREATE TRIGGER platform_job_kept BEFORE UPDATE ON identity.platform_job FOR EACH ROW EXECUTE FUNCTION platform.platform_job_kept();


--
-- Name: holiday_list_day day_kept; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER day_kept BEFORE INSERT OR DELETE OR UPDATE ON platform.holiday_list_day FOR EACH ROW EXECUTE FUNCTION platform.holiday_row_kept();


--
-- Name: holiday_list_day day_never_emptied; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER day_never_emptied BEFORE TRUNCATE ON platform.holiday_list_day FOR EACH STATEMENT EXECUTE FUNCTION platform.holiday_row_kept();


--
-- Name: holiday_list list_kept; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER list_kept BEFORE INSERT OR DELETE OR UPDATE ON platform.holiday_list FOR EACH ROW EXECUTE FUNCTION platform.holiday_row_kept();


--
-- Name: holiday_list list_never_emptied; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER list_never_emptied BEFORE TRUNCATE ON platform.holiday_list FOR EACH STATEMENT EXECUTE FUNCTION platform.holiday_row_kept();


--
-- Name: operator_table_version version_never_emptied; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER version_never_emptied BEFORE TRUNCATE ON platform.operator_table_version FOR EACH STATEMENT EXECUTE FUNCTION platform.operator_table_version_kept();


--
-- Name: operator_table_version version_only_released; Type: TRIGGER; Schema: platform; Owner: rcm_owner_tables
--

CREATE TRIGGER version_only_released BEFORE INSERT OR DELETE OR UPDATE ON platform.operator_table_version FOR EACH ROW EXECUTE FUNCTION platform.operator_table_version_kept();


--
-- Name: platform_step platform_step_kept; Type: TRIGGER; Schema: queue; Owner: rcm_owner_tables
--

CREATE TRIGGER platform_step_kept BEFORE UPDATE ON queue.platform_step FOR EACH ROW EXECUTE FUNCTION platform.step_kept();


--
-- Name: step step_kept; Type: TRIGGER; Schema: queue; Owner: rcm_owner_tables
--

CREATE TRIGGER step_kept BEFORE UPDATE ON queue.step FOR EACH ROW EXECUTE FUNCTION platform.step_kept();


--
-- Name: event event_action_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event
    ADD CONSTRAINT event_action_fkey FOREIGN KEY (action) REFERENCES audit.action(code);


--
-- Name: event event_firm_id_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event
    ADD CONSTRAINT event_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: event event_reason_code_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event
    ADD CONSTRAINT event_reason_code_fkey FOREIGN KEY (reason_code) REFERENCES audit.reason_code(code);


--
-- Name: event_record event_record_firm_id_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event_record
    ADD CONSTRAINT event_record_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: event_record event_record_record_type_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event_record
    ADD CONSTRAINT event_record_record_type_fkey FOREIGN KEY (record_type) REFERENCES audit.record_type(code);


--
-- Name: event event_record_type_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event
    ADD CONSTRAINT event_record_type_fkey FOREIGN KEY (record_type) REFERENCES audit.record_type(code);


--
-- Name: event_unsealed event_unsealed_firm_id_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.event_unsealed
    ADD CONSTRAINT event_unsealed_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: identity_record identity_record_firm_id_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.identity_record
    ADD CONSTRAINT identity_record_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: identity_record identity_record_subject_type_fkey; Type: FK CONSTRAINT; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE ONLY audit.identity_record
    ADD CONSTRAINT identity_record_subject_type_fkey FOREIGN KEY (subject_type) REFERENCES audit.record_type(code);


--
-- Name: classification_and_link classification_and_link_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_account FOREIGN KEY (firm_id, decided_by) REFERENCES identity.account(firm_id, id);


--
-- Name: classification_and_link classification_and_link_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: classification_and_link classification_and_link_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: classification_and_link classification_and_link_part_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_part_practice FOREIGN KEY (firm_id, part_id, practice_id) REFERENCES files.part(firm_id, id, practice_id);


--
-- Name: classification_and_link classification_and_link_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.classification_and_link
    ADD CONSTRAINT classification_and_link_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: confirmed_word confirmed_word_confirmed_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_confirmed_by FOREIGN KEY (firm_id, confirmed_by) REFERENCES identity.account(firm_id, id);


--
-- Name: confirmed_word confirmed_word_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: confirmed_word confirmed_word_page; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_page FOREIGN KEY (firm_id, page_id) REFERENCES files.page(firm_id, id);


--
-- Name: confirmed_word confirmed_word_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: confirmed_word confirmed_word_version; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.confirmed_word
    ADD CONSTRAINT confirmed_word_version FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version(firm_id, id);


--
-- Name: legal_hold legal_hold_copied_from; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_copied_from FOREIGN KEY (firm_id, copied_from_id) REFERENCES files.legal_hold(firm_id, id);


--
-- Name: legal_hold legal_hold_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: legal_hold legal_hold_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: legal_hold legal_hold_set_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.legal_hold
    ADD CONSTRAINT legal_hold_set_by FOREIGN KEY (firm_id, set_by) REFERENCES identity.account(firm_id, id);


--
-- Name: page page_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: page_mask page_mask_confirmed_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_confirmed_by FOREIGN KEY (firm_id, confirmed_by) REFERENCES identity.account(firm_id, id);


--
-- Name: page_mask page_mask_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: page_mask page_mask_marked_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_marked_by FOREIGN KEY (firm_id, marked_by) REFERENCES identity.account(firm_id, id);


--
-- Name: page_mask page_mask_page; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_page FOREIGN KEY (firm_id, page_id) REFERENCES files.page(firm_id, id);


--
-- Name: page_mask page_mask_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: page_mask page_mask_replaces; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page_mask
    ADD CONSTRAINT page_mask_replaces FOREIGN KEY (firm_id, replaces_id) REFERENCES files.page_mask(firm_id, id);


--
-- Name: page page_masked_image; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_masked_image FOREIGN KEY (firm_id, masked_image) REFERENCES files.stored_object(firm_id, id);


--
-- Name: page page_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: page page_practice_of_firm; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_practice_of_firm FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: page page_received_file; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.page
    ADD CONSTRAINT page_received_file FOREIGN KEY (firm_id, received_file_id) REFERENCES files.received_file(firm_id, id);


--
-- Name: part part_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_account FOREIGN KEY (firm_id, origin_account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: part part_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: part part_practice_of_firm; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_practice_of_firm FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: part part_receipt; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_receipt FOREIGN KEY (firm_id, receipt_id) REFERENCES files.received_file_live_key(firm_id, id);


--
-- Name: part part_received_file; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_received_file FOREIGN KEY (firm_id, received_file_id) REFERENCES files.received_file(firm_id, id);


--
-- Name: part part_split_from; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_split_from FOREIGN KEY (firm_id, split_from_id) REFERENCES files.part(firm_id, id);


--
-- Name: part part_stored_object; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.part
    ADD CONSTRAINT part_stored_object FOREIGN KEY (firm_id, object) REFERENCES files.stored_object(firm_id, id);


--
-- Name: received_file received_file_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_account FOREIGN KEY (firm_id, origin_account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: received_file received_file_earlier_receipt; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_earlier_receipt FOREIGN KEY (firm_id, earlier_receipt_id) REFERENCES files.received_file_live_key(firm_id, id);


--
-- Name: received_file received_file_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: received_file_live_key received_file_live_key_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file_live_key
    ADD CONSTRAINT received_file_live_key_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: received_file received_file_receipt; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_receipt FOREIGN KEY (firm_id, receipt_id) REFERENCES files.received_file_live_key(firm_id, id);


--
-- Name: received_file received_file_stored_object; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.received_file
    ADD CONSTRAINT received_file_stored_object FOREIGN KEY (firm_id, object) REFERENCES files.stored_object(firm_id, id);


--
-- Name: refused_file_record refused_file_record_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.refused_file_record
    ADD CONSTRAINT refused_file_record_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: refused_file_record refused_file_record_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.refused_file_record
    ADD CONSTRAINT refused_file_record_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: removal removal_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.removal
    ADD CONSTRAINT removal_account FOREIGN KEY (firm_id, removed_by) REFERENCES identity.account(firm_id, id);


--
-- Name: removal removal_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.removal
    ADD CONSTRAINT removal_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: removal removal_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.removal
    ADD CONSTRAINT removal_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: removal removal_restored_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.removal
    ADD CONSTRAINT removal_restored_account FOREIGN KEY (firm_id, restored_by) REFERENCES identity.account(firm_id, id);


--
-- Name: retention_rule retention_rule_cancelled_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.retention_rule
    ADD CONSTRAINT retention_rule_cancelled_by FOREIGN KEY (firm_id, cancelled_by) REFERENCES identity.account(firm_id, id);


--
-- Name: retention_rule retention_rule_changed_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.retention_rule
    ADD CONSTRAINT retention_rule_changed_by FOREIGN KEY (firm_id, changed_by) REFERENCES identity.account(firm_id, id);


--
-- Name: retention_rule retention_rule_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.retention_rule
    ADD CONSTRAINT retention_rule_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: stored_object stored_object_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: stored_object stored_object_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.stored_object
    ADD CONSTRAINT stored_object_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_flag text_flag_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: text_flag text_flag_page; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_page FOREIGN KEY (firm_id, page_id) REFERENCES files.page(firm_id, id);


--
-- Name: text_flag text_flag_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: text_flag text_flag_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_flag text_flag_resolved_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_resolved_by FOREIGN KEY (firm_id, resolved_by) REFERENCES identity.account(firm_id, id);


--
-- Name: text_flag text_flag_version; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_flag
    ADD CONSTRAINT text_flag_version FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version(firm_id, id);


--
-- Name: text_page text_page_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: text_page text_page_object; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_object FOREIGN KEY (firm_id, object) REFERENCES files.stored_object(firm_id, id);


--
-- Name: text_page text_page_page; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_page FOREIGN KEY (firm_id, page_id) REFERENCES files.page(firm_id, id);


--
-- Name: text_page text_page_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_page
    ADD CONSTRAINT text_page_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_version text_version_corrected_by; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_corrected_by FOREIGN KEY (firm_id, corrected_by) REFERENCES identity.account(firm_id, id);


--
-- Name: text_version text_version_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: text_version_page text_version_page_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: text_version_page text_version_page_page; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_page FOREIGN KEY (firm_id, page_id) REFERENCES files.page(firm_id, id);


--
-- Name: text_version_page text_version_page_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_version_page text_version_page_text; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_text FOREIGN KEY (firm_id, text_page_id) REFERENCES files.text_page(firm_id, id);


--
-- Name: text_version_page text_version_page_version; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_page
    ADD CONSTRAINT text_version_page_version FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version(firm_id, id);


--
-- Name: text_version text_version_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: text_version text_version_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_version text_version_previous; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version
    ADD CONSTRAINT text_version_previous FOREIGN KEY (firm_id, previous_id) REFERENCES files.text_version(firm_id, id);


--
-- Name: text_version_state text_version_state_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_state
    ADD CONSTRAINT text_version_state_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: text_version_state text_version_state_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_state
    ADD CONSTRAINT text_version_state_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: text_version_state text_version_state_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_state
    ADD CONSTRAINT text_version_state_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: text_version_state text_version_state_version; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.text_version_state
    ADD CONSTRAINT text_version_state_version FOREIGN KEY (firm_id, text_version_id) REFERENCES files.text_version(firm_id, id);


--
-- Name: ticket ticket_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: ticket ticket_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: ticket ticket_part; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_part FOREIGN KEY (firm_id, part_id) REFERENCES files.part(firm_id, id);


--
-- Name: ticket ticket_part_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_part_practice FOREIGN KEY (firm_id, part_id, practice_id) REFERENCES files.part(firm_id, id, practice_id);


--
-- Name: ticket ticket_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.ticket
    ADD CONSTRAINT ticket_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: upload upload_account; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.upload
    ADD CONSTRAINT upload_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: upload upload_firm_id_fkey; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.upload
    ADD CONSTRAINT upload_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: upload upload_practice; Type: FK CONSTRAINT; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE ONLY files.upload
    ADD CONSTRAINT upload_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: account account_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.account
    ADD CONSTRAINT account_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: invitation invitation_account; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: invitation invitation_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: invitation invitation_inviter; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_inviter FOREIGN KEY (firm_id, invited_by) REFERENCES identity.account(firm_id, id);


--
-- Name: invitation invitation_role; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.invitation
    ADD CONSTRAINT invitation_role FOREIGN KEY (role_code, role_side) REFERENCES identity.role_key(code, side);


--
-- Name: job job_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job
    ADD CONSTRAINT job_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: job_practice job_practice_job; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job_practice
    ADD CONSTRAINT job_practice_job FOREIGN KEY (firm_id, job_id) REFERENCES identity.job(firm_id, id);


--
-- Name: job_practice job_practice_practice; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job_practice
    ADD CONSTRAINT job_practice_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: job job_started_by; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job
    ADD CONSTRAINT job_started_by FOREIGN KEY (firm_id, started_by) REFERENCES identity.account(firm_id, id);


--
-- Name: job job_takes_over; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.job
    ADD CONSTRAINT job_takes_over FOREIGN KEY (firm_id, takes_over_id) REFERENCES identity.job(firm_id, id);


--
-- Name: location_setting location_setting_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.location_setting
    ADD CONSTRAINT location_setting_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: location_setting location_setting_firm_id_practice_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.location_setting
    ADD CONSTRAINT location_setting_firm_id_practice_id_fkey FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: passkey passkey_account; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.passkey
    ADD CONSTRAINT passkey_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: passkey passkey_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.passkey
    ADD CONSTRAINT passkey_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: permission permission_name_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.permission
    ADD CONSTRAINT permission_name_fkey FOREIGN KEY (name) REFERENCES identity.permission_key(name);


--
-- Name: platform_job platform_job_concerned_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.platform_job
    ADD CONSTRAINT platform_job_concerned_firm_id_fkey FOREIGN KEY (concerned_firm_id) REFERENCES identity.firm(id);


--
-- Name: practice_assignment practice_assignment_firm_id_account_id_account_kind_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice_assignment
    ADD CONSTRAINT practice_assignment_firm_id_account_id_account_kind_fkey FOREIGN KEY (firm_id, account_id, account_kind) REFERENCES identity.account(firm_id, id, kind);


--
-- Name: practice_assignment practice_assignment_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice_assignment
    ADD CONSTRAINT practice_assignment_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: practice_assignment practice_assignment_firm_id_practice_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice_assignment
    ADD CONSTRAINT practice_assignment_firm_id_practice_id_fkey FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: practice_assignment practice_assignment_given_by; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice_assignment
    ADD CONSTRAINT practice_assignment_given_by FOREIGN KEY (firm_id, given_by) REFERENCES identity.account(firm_id, id);


--
-- Name: practice practice_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.practice
    ADD CONSTRAINT practice_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: role role_code_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role
    ADD CONSTRAINT role_code_fkey FOREIGN KEY (code) REFERENCES identity.role_key(code);


--
-- Name: role_grant role_grant_firm_id_account_id_account_kind_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_grant
    ADD CONSTRAINT role_grant_firm_id_account_id_account_kind_fkey FOREIGN KEY (firm_id, account_id, account_kind) REFERENCES identity.account(firm_id, id, kind);


--
-- Name: role_grant role_grant_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_grant
    ADD CONSTRAINT role_grant_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: role_grant role_grant_given_by; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_grant
    ADD CONSTRAINT role_grant_given_by FOREIGN KEY (firm_id, given_by) REFERENCES identity.account(firm_id, id);


--
-- Name: role_grant role_grant_role_code_role_side_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_grant
    ADD CONSTRAINT role_grant_role_code_role_side_fkey FOREIGN KEY (role_code, role_side) REFERENCES identity.role_key(code, side);


--
-- Name: role_permission role_permission_permission_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_permission
    ADD CONSTRAINT role_permission_permission_id_fkey FOREIGN KEY (permission_id) REFERENCES identity.permission(id);


--
-- Name: role_permission role_permission_role_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.role_permission
    ADD CONSTRAINT role_permission_role_id_fkey FOREIGN KEY (role_id) REFERENCES identity.role(id);


--
-- Name: session session_firm_id_account_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_firm_id_account_id_fkey FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: session session_firm_id_fkey; Type: FK CONSTRAINT; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE ONLY identity.session
    ADD CONSTRAINT session_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: delivery delivery_account; Type: FK CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.delivery
    ADD CONSTRAINT delivery_account FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: delivery delivery_firm_id_fkey; Type: FK CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.delivery
    ADD CONSTRAINT delivery_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: delivery delivery_notification; Type: FK CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.delivery
    ADD CONSTRAINT delivery_notification FOREIGN KEY (firm_id, notification_id) REFERENCES notice.notification(firm_id, id);


--
-- Name: notification notification_firm_id_fkey; Type: FK CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.notification
    ADD CONSTRAINT notification_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: notification notification_practice; Type: FK CONSTRAINT; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE ONLY notice.notification
    ADD CONSTRAINT notification_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: holiday_list_day holiday_list_day_holiday_list_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list_day
    ADD CONSTRAINT holiday_list_day_holiday_list_fkey FOREIGN KEY (holiday_list) REFERENCES platform.holiday_list(id);


--
-- Name: holiday_list holiday_list_operator_table_version_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.holiday_list
    ADD CONSTRAINT holiday_list_operator_table_version_fkey FOREIGN KEY (operator_table_version) REFERENCES platform.operator_table_version(id);


--
-- Name: operator_table_version operator_table_version_operator_table_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.operator_table_version
    ADD CONSTRAINT operator_table_version_operator_table_fkey FOREIGN KEY (operator_table) REFERENCES platform.operator_table(code);


--
-- Name: request_key request_key_firm_id_account_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.request_key
    ADD CONSTRAINT request_key_firm_id_account_id_fkey FOREIGN KEY (firm_id, account_id) REFERENCES identity.account(firm_id, id);


--
-- Name: request_key request_key_firm_id_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.request_key
    ADD CONSTRAINT request_key_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: request_key_outcome request_key_outcome_firm_id_account_id_key_hash_fkey; Type: FK CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.request_key_outcome
    ADD CONSTRAINT request_key_outcome_firm_id_account_id_key_hash_fkey FOREIGN KEY (firm_id, account_id, key_hash) REFERENCES platform.request_key(firm_id, account_id, key_hash);


--
-- Name: platform_step platform_step_firm_id_fkey; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.platform_step
    ADD CONSTRAINT platform_step_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: platform_step platform_step_job; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.platform_step
    ADD CONSTRAINT platform_step_job FOREIGN KEY (platform_job_id, concerns) REFERENCES identity.platform_job(id, concerns);


--
-- Name: platform_step platform_step_waits_for_kind; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.platform_step
    ADD CONSTRAINT platform_step_waits_for_kind FOREIGN KEY (waits_kind, waits_of, waits_from) REFERENCES queue.step_kind(code, of, purpose_from);


--
-- Name: step step_firm_id_fkey; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step
    ADD CONSTRAINT step_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: step step_job; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step
    ADD CONSTRAINT step_job FOREIGN KEY (firm_id, job_id) REFERENCES identity.job(firm_id, id);


--
-- Name: step step_waits_for_kind; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.step
    ADD CONSTRAINT step_waits_for_kind FOREIGN KEY (waits_kind, waits_of, waits_from) REFERENCES queue.step_kind(code, of, purpose_from);


--
-- Name: turn turn_firm_id_fkey; Type: FK CONSTRAINT; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE ONLY queue.turn
    ADD CONSTRAINT turn_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: setting setting_account; Type: FK CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_account FOREIGN KEY (firm_id, set_by) REFERENCES identity.account(firm_id, id);


--
-- Name: setting setting_firm_id_fkey; Type: FK CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_firm_id_fkey FOREIGN KEY (firm_id) REFERENCES identity.firm(id);


--
-- Name: setting setting_practice; Type: FK CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_practice FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice(firm_id, id);


--
-- Name: setting setting_previous; Type: FK CONSTRAINT; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE ONLY settings.setting
    ADD CONSTRAINT setting_previous FOREIGN KEY (firm_id, key, target, previous) REFERENCES settings.setting(firm_id, key, target, version);


--
-- Name: event; Type: ROW SECURITY; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event ENABLE ROW LEVEL SECURITY;

--
-- Name: event_record; Type: ROW SECURITY; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event_record ENABLE ROW LEVEL SECURITY;

--
-- Name: event_unsealed; Type: ROW SECURITY; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.event_unsealed ENABLE ROW LEVEL SECURITY;

--
-- Name: identity_record; Type: ROW SECURITY; Schema: audit; Owner: rcm_owner_tables
--

ALTER TABLE audit.identity_record ENABLE ROW LEVEL SECURITY;

--
-- Name: event rcm_owner_audit_insert; Type: POLICY; Schema: audit; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_insert ON audit.event FOR INSERT TO rcm_owner_audit WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: event_record rcm_owner_audit_insert; Type: POLICY; Schema: audit; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_insert ON audit.event_record FOR INSERT TO rcm_owner_audit WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: event_unsealed rcm_owner_audit_insert; Type: POLICY; Schema: audit; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_insert ON audit.event_unsealed FOR INSERT TO rcm_owner_audit WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: identity_record rcm_owner_audit_insert; Type: POLICY; Schema: audit; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_insert ON audit.identity_record FOR INSERT TO rcm_owner_audit WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: identity_record rcm_owner_audit_select; Type: POLICY; Schema: audit; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_select ON audit.identity_record FOR SELECT TO rcm_owner_audit USING (true);


--
-- Name: classification_and_link; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.classification_and_link ENABLE ROW LEVEL SECURITY;

--
-- Name: confirmed_word; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.confirmed_word ENABLE ROW LEVEL SECURITY;

--
-- Name: legal_hold; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.legal_hold ENABLE ROW LEVEL SECURITY;

--
-- Name: page; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.page ENABLE ROW LEVEL SECURITY;

--
-- Name: page_mask; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.page_mask ENABLE ROW LEVEL SECURITY;

--
-- Name: part; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.part ENABLE ROW LEVEL SECURITY;

--
-- Name: stored_object rcm_application_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_insert ON files.stored_object FOR INSERT TO rcm_application WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: upload rcm_application_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_insert ON files.upload FOR INSERT TO rcm_application WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: stored_object rcm_application_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON files.stored_object FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: upload rcm_application_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON files.upload FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: stored_object rcm_application_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_update ON files.stored_object FOR UPDATE TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff))) WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: upload rcm_application_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_update ON files.upload FOR UPDATE TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff))) WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: classification_and_link rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.classification_and_link FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: legal_hold rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.legal_hold FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: part rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.part FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: received_file rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.received_file FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: received_file_live_key rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.received_file_live_key FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: removal rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.removal FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: retention_rule rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.retention_rule FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: ticket rcm_owner_files_delete; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_delete ON files.ticket FOR DELETE TO rcm_owner_files USING (true);


--
-- Name: classification_and_link rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.classification_and_link FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: confirmed_word rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.confirmed_word FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: legal_hold rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.legal_hold FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: page rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.page FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: page_mask rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.page_mask FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: part rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.part FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: received_file rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.received_file FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: received_file_live_key rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.received_file_live_key FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: refused_file_record rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.refused_file_record FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: removal rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.removal FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: retention_rule rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.retention_rule FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: stored_object rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.stored_object FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_flag rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.text_flag FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_page rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.text_page FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.text_version FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version_page rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.text_version_page FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version_state rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.text_version_state FOR INSERT TO rcm_owner_files WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: ticket rcm_owner_files_insert; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_insert ON files.ticket FOR INSERT TO rcm_owner_files WITH CHECK (true);


--
-- Name: classification_and_link rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.classification_and_link FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: confirmed_word rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.confirmed_word FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: legal_hold rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.legal_hold FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: page rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.page FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: page_mask rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.page_mask FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: part rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.part FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: received_file rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.received_file FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: received_file_live_key rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.received_file_live_key FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: refused_file_record rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.refused_file_record FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: removal rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.removal FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: retention_rule rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.retention_rule FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: stored_object rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.stored_object FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: text_flag rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.text_flag FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_page rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.text_page FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.text_version FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version_page rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.text_version_page FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version_state rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.text_version_state FOR SELECT TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: ticket rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.ticket FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: upload rcm_owner_files_select; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_select ON files.upload FOR SELECT TO rcm_owner_files USING (true);


--
-- Name: classification_and_link rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.classification_and_link FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: legal_hold rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.legal_hold FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: page rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.page FOR UPDATE TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: page_mask rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.page_mask FOR UPDATE TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: part rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.part FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: received_file rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.received_file FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: received_file_live_key rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.received_file_live_key FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: removal rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.removal FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: retention_rule rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.retention_rule FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: stored_object rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.stored_object FOR UPDATE TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_flag rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.text_flag FOR UPDATE TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: text_version_state rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.text_version_state FOR UPDATE TO rcm_owner_files USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: ticket rcm_owner_files_update; Type: POLICY; Schema: files; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_files_update ON files.ticket FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);


--
-- Name: received_file; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.received_file ENABLE ROW LEVEL SECURITY;

--
-- Name: received_file_live_key; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.received_file_live_key ENABLE ROW LEVEL SECURITY;

--
-- Name: refused_file_record; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.refused_file_record ENABLE ROW LEVEL SECURITY;

--
-- Name: removal; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.removal ENABLE ROW LEVEL SECURITY;

--
-- Name: retention_rule; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.retention_rule ENABLE ROW LEVEL SECURITY;

--
-- Name: stored_object; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.stored_object ENABLE ROW LEVEL SECURITY;

--
-- Name: text_flag; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.text_flag ENABLE ROW LEVEL SECURITY;

--
-- Name: text_page; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.text_page ENABLE ROW LEVEL SECURITY;

--
-- Name: text_version; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.text_version ENABLE ROW LEVEL SECURITY;

--
-- Name: text_version_page; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.text_version_page ENABLE ROW LEVEL SECURITY;

--
-- Name: text_version_state; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.text_version_state ENABLE ROW LEVEL SECURITY;

--
-- Name: ticket; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.ticket ENABLE ROW LEVEL SECURITY;

--
-- Name: upload; Type: ROW SECURITY; Schema: files; Owner: rcm_owner_tables
--

ALTER TABLE files.upload ENABLE ROW LEVEL SECURITY;

--
-- Name: account; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.account ENABLE ROW LEVEL SECURITY;

--
-- Name: firm; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.firm ENABLE ROW LEVEL SECURITY;

--
-- Name: invitation; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.invitation ENABLE ROW LEVEL SECURITY;

--
-- Name: job; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.job ENABLE ROW LEVEL SECURITY;

--
-- Name: job_practice; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.job_practice ENABLE ROW LEVEL SECURITY;

--
-- Name: location_setting; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.location_setting ENABLE ROW LEVEL SECURITY;

--
-- Name: passkey; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.passkey ENABLE ROW LEVEL SECURITY;

--
-- Name: platform_job; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.platform_job ENABLE ROW LEVEL SECURITY;

--
-- Name: practice; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.practice ENABLE ROW LEVEL SECURITY;

--
-- Name: practice_assignment; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.practice_assignment ENABLE ROW LEVEL SECURITY;

--
-- Name: account rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.account FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: firm rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.firm FOR SELECT TO rcm_application USING (((id = ( SELECT platform.scope_firm() AS scope_firm)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: invitation rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.invitation FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ( SELECT platform.scope_reaches('user.invite'::text, NULL::uuid) AS scope_reaches) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: location_setting rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.location_setting FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (( SELECT platform.scope_reaches('firm.location.manage'::text, NULL::uuid) AS scope_reaches) OR ((practice_id IS NOT NULL) AND ( SELECT platform.scope_reaches('firm.location.manage'::text, COALESCE((platform.scope_practices())[1], '00000000-0000-0000-0000-000000000000'::uuid)) AS scope_reaches) AND (( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: practice rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.practice FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (( SELECT platform.scope_all() AS scope_all) OR (id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: practice_assignment rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.practice_assignment FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (( SELECT platform.scope_reaches('practice.assign'::text, NULL::uuid) AS scope_reaches) OR ((practice_id IS NOT NULL) AND ( SELECT platform.scope_reaches('practice.assign'::text, COALESCE((platform.scope_practices())[1], '00000000-0000-0000-0000-000000000000'::uuid)) AS scope_reaches) AND (( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: role_grant rcm_application_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON identity.role_grant FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ( SELECT platform.scope_reaches('user.role.assign'::text, NULL::uuid) AS scope_reaches) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: invitation rcm_owner_access_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_insert ON identity.invitation FOR INSERT TO rcm_owner_access WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: practice_assignment rcm_owner_access_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_insert ON identity.practice_assignment FOR INSERT TO rcm_owner_access WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: role_grant rcm_owner_access_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_insert ON identity.role_grant FOR INSERT TO rcm_owner_access WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: account rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.account FOR SELECT TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: firm rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.firm FOR SELECT TO rcm_owner_access USING ((id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: invitation rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.invitation FOR SELECT TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: practice rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.practice FOR SELECT TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: practice_assignment rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.practice_assignment FOR SELECT TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: role_grant rcm_owner_access_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_select ON identity.role_grant FOR SELECT TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: account rcm_owner_access_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_update ON identity.account FOR UPDATE TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: firm rcm_owner_access_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_update ON identity.firm FOR UPDATE TO rcm_owner_access USING ((id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: invitation rcm_owner_access_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_update ON identity.invitation FOR UPDATE TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: practice_assignment rcm_owner_access_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_update ON identity.practice_assignment FOR UPDATE TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: role_grant rcm_owner_access_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_access_update ON identity.role_grant FOR UPDATE TO rcm_owner_access USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: job rcm_owner_audit_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_select ON identity.job FOR SELECT TO rcm_owner_audit USING (true);


--
-- Name: practice rcm_owner_audit_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_select ON identity.practice FOR SELECT TO rcm_owner_audit USING (true);


--
-- Name: role_grant rcm_owner_audit_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_audit_select ON identity.role_grant FOR SELECT TO rcm_owner_audit USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: account rcm_owner_notice_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_select ON identity.account FOR SELECT TO rcm_owner_notice USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: role_grant rcm_owner_notice_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_select ON identity.role_grant FOR SELECT TO rcm_owner_notice USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: job rcm_owner_queue_delete; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON identity.job FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: job_practice rcm_owner_queue_delete; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON identity.job_practice FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: platform_job rcm_owner_queue_delete; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON identity.platform_job FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: job rcm_owner_queue_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON identity.job FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: job_practice rcm_owner_queue_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON identity.job_practice FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: platform_job rcm_owner_queue_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON identity.platform_job FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: job rcm_owner_queue_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON identity.job FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: job_practice rcm_owner_queue_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON identity.job_practice FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: platform_job rcm_owner_queue_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON identity.platform_job FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: practice rcm_owner_queue_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON identity.practice FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: job rcm_owner_queue_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON identity.job FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: job_practice rcm_owner_queue_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON identity.job_practice FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: platform_job rcm_owner_queue_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON identity.platform_job FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: account rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.account FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: firm rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.firm FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: invitation rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.invitation FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: job rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.job FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: job_practice rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.job_practice FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: location_setting rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.location_setting FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: passkey rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.passkey FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: platform_job rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.platform_job FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: practice rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.practice FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: practice_assignment rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.practice_assignment FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: role_grant rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.role_grant FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: session rcm_owner_scope_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON identity.session FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: session rcm_owner_scope_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_update ON identity.session FOR UPDATE TO rcm_owner_scope USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: session rcm_owner_session_insert; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_insert ON identity.session FOR INSERT TO rcm_owner_session WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: account rcm_owner_session_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_select ON identity.account FOR SELECT TO rcm_owner_session USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: firm rcm_owner_session_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_select ON identity.firm FOR SELECT TO rcm_owner_session USING ((id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: passkey rcm_owner_session_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_select ON identity.passkey FOR SELECT TO rcm_owner_session USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: session rcm_owner_session_select; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_select ON identity.session FOR SELECT TO rcm_owner_session USING (true);


--
-- Name: passkey rcm_owner_session_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_update ON identity.passkey FOR UPDATE TO rcm_owner_session USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: session rcm_owner_session_update; Type: POLICY; Schema: identity; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_session_update ON identity.session FOR UPDATE TO rcm_owner_session USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: role_grant; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.role_grant ENABLE ROW LEVEL SECURITY;

--
-- Name: session; Type: ROW SECURITY; Schema: identity; Owner: rcm_owner_tables
--

ALTER TABLE identity.session ENABLE ROW LEVEL SECURITY;

--
-- Name: delivery; Type: ROW SECURITY; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE notice.delivery ENABLE ROW LEVEL SECURITY;

--
-- Name: notification; Type: ROW SECURITY; Schema: notice; Owner: rcm_owner_tables
--

ALTER TABLE notice.notification ENABLE ROW LEVEL SECURITY;

--
-- Name: delivery rcm_owner_notice_insert; Type: POLICY; Schema: notice; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_insert ON notice.delivery FOR INSERT TO rcm_owner_notice WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: notification rcm_owner_notice_insert; Type: POLICY; Schema: notice; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_insert ON notice.notification FOR INSERT TO rcm_owner_notice WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: delivery rcm_owner_notice_select; Type: POLICY; Schema: notice; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_select ON notice.delivery FOR SELECT TO rcm_owner_notice USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: notification rcm_owner_notice_select; Type: POLICY; Schema: notice; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_select ON notice.notification FOR SELECT TO rcm_owner_notice USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: delivery rcm_owner_notice_update; Type: POLICY; Schema: notice; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_notice_update ON notice.delivery FOR UPDATE TO rcm_owner_notice USING ((firm_id = ( SELECT platform.scope_firm() AS scope_firm))) WITH CHECK ((firm_id = ( SELECT platform.scope_firm() AS scope_firm)));


--
-- Name: request_key rcm_application_insert; Type: POLICY; Schema: platform; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_insert ON platform.request_key FOR INSERT TO rcm_application WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: request_key_outcome rcm_application_insert; Type: POLICY; Schema: platform; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_insert ON platform.request_key_outcome FOR INSERT TO rcm_application WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: request_key rcm_application_select; Type: POLICY; Schema: platform; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON platform.request_key FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: request_key_outcome rcm_application_select; Type: POLICY; Schema: platform; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON platform.request_key_outcome FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND (account_id = ( SELECT platform.scope_account() AS scope_account)) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: request_key; Type: ROW SECURITY; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE platform.request_key ENABLE ROW LEVEL SECURITY;

--
-- Name: request_key_outcome; Type: ROW SECURITY; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE platform.request_key_outcome ENABLE ROW LEVEL SECURITY;

--
-- Name: platform_step; Type: ROW SECURITY; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE queue.platform_step ENABLE ROW LEVEL SECURITY;

--
-- Name: platform_step rcm_owner_queue_delete; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON queue.platform_step FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: step rcm_owner_queue_delete; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON queue.step FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: turn rcm_owner_queue_delete; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_delete ON queue.turn FOR DELETE TO rcm_owner_queue USING (true);


--
-- Name: platform_step rcm_owner_queue_insert; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON queue.platform_step FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: step rcm_owner_queue_insert; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON queue.step FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: turn rcm_owner_queue_insert; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_insert ON queue.turn FOR INSERT TO rcm_owner_queue WITH CHECK (true);


--
-- Name: platform_step rcm_owner_queue_select; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON queue.platform_step FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: step rcm_owner_queue_select; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON queue.step FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: turn rcm_owner_queue_select; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_select ON queue.turn FOR SELECT TO rcm_owner_queue USING (true);


--
-- Name: platform_step rcm_owner_queue_update; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON queue.platform_step FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: step rcm_owner_queue_update; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON queue.step FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: turn rcm_owner_queue_update; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_queue_update ON queue.turn FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);


--
-- Name: platform_step rcm_owner_scope_select; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON queue.platform_step FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: step rcm_owner_scope_select; Type: POLICY; Schema: queue; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_scope_select ON queue.step FOR SELECT TO rcm_owner_scope USING (true);


--
-- Name: step; Type: ROW SECURITY; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE queue.step ENABLE ROW LEVEL SECURITY;

--
-- Name: turn; Type: ROW SECURITY; Schema: queue; Owner: rcm_owner_tables
--

ALTER TABLE queue.turn ENABLE ROW LEVEL SECURITY;

--
-- Name: setting rcm_application_insert; Type: POLICY; Schema: settings; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_insert ON settings.setting FOR INSERT TO rcm_application WITH CHECK (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: setting rcm_application_select; Type: POLICY; Schema: settings; Owner: rcm_owner_tables
--

CREATE POLICY rcm_application_select ON settings.setting FOR SELECT TO rcm_application USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: setting rcm_emergency_select; Type: POLICY; Schema: settings; Owner: rcm_owner_tables
--

CREATE POLICY rcm_emergency_select ON settings.setting FOR SELECT TO rcm_emergency USING (((firm_id = ( SELECT platform.scope_firm() AS scope_firm)) AND ((practice_id IS NULL) OR ( SELECT platform.scope_all() AS scope_all) OR (practice_id = ANY (( SELECT platform.scope_practices() AS scope_practices)::uuid[]))) AND ( SELECT platform.scope_is_of_staff() AS scope_is_of_staff)));


--
-- Name: setting; Type: ROW SECURITY; Schema: settings; Owner: rcm_owner_tables
--

ALTER TABLE settings.setting ENABLE ROW LEVEL SECURITY;

--
-- Name: challenge; Type: ROW SECURITY; Schema: short; Owner: rcm_owner_tables
--

ALTER TABLE short.challenge ENABLE ROW LEVEL SECURITY;

--
-- Name: challenge rcm_owner_short_delete; Type: POLICY; Schema: short; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_short_delete ON short.challenge FOR DELETE TO rcm_owner_short USING (true);


--
-- Name: challenge rcm_owner_short_insert; Type: POLICY; Schema: short; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_short_insert ON short.challenge FOR INSERT TO rcm_owner_short WITH CHECK (true);


--
-- Name: challenge rcm_owner_short_select; Type: POLICY; Schema: short; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_short_select ON short.challenge FOR SELECT TO rcm_owner_short USING (true);


--
-- Name: challenge rcm_owner_short_update; Type: POLICY; Schema: short; Owner: rcm_owner_tables
--

CREATE POLICY rcm_owner_short_update ON short.challenge FOR UPDATE TO rcm_owner_short USING (true) WITH CHECK (true);


--
-- Name: SCHEMA audit; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA audit TO rcm_application;
GRANT USAGE ON SCHEMA audit TO rcm_owner_audit;


--
-- Name: SCHEMA files; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA files TO rcm_application;
GRANT USAGE ON SCHEMA files TO rcm_owner_files;
GRANT USAGE ON SCHEMA files TO rcm_job_normal;


--
-- Name: SCHEMA identity; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA identity TO rcm_application;
GRANT USAGE ON SCHEMA identity TO rcm_owner_scope;
GRANT USAGE ON SCHEMA identity TO rcm_owner_audit;
GRANT USAGE ON SCHEMA identity TO rcm_owner_queue;
GRANT USAGE ON SCHEMA identity TO rcm_owner_session;
GRANT USAGE ON SCHEMA identity TO rcm_owner_access;
GRANT USAGE ON SCHEMA identity TO rcm_owner_notice;


--
-- Name: SCHEMA notice; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA notice TO rcm_owner_notice;


--
-- Name: SCHEMA platform; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT ALL ON SCHEMA platform TO rcm_owner_scope;
GRANT ALL ON SCHEMA platform TO rcm_owner_audit;
GRANT ALL ON SCHEMA platform TO rcm_owner_queue;
GRANT ALL ON SCHEMA platform TO rcm_owner_files;
GRANT ALL ON SCHEMA platform TO rcm_owner_session;
GRANT ALL ON SCHEMA platform TO rcm_owner_access;
GRANT ALL ON SCHEMA platform TO rcm_owner_notice;
GRANT ALL ON SCHEMA platform TO rcm_owner_short;
GRANT USAGE ON SCHEMA platform TO rcm_migration;
GRANT USAGE ON SCHEMA platform TO rcm_application;
GRANT USAGE ON SCHEMA platform TO rcm_emergency;
GRANT USAGE ON SCHEMA platform TO rcm_job_interactive;
GRANT USAGE ON SCHEMA platform TO rcm_job_normal;
GRANT USAGE ON SCHEMA platform TO rcm_job_bulk;
GRANT USAGE ON SCHEMA platform TO rcm_resolve;
GRANT USAGE ON SCHEMA platform TO rcm_sign_in;


--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: pg_database_owner
--

REVOKE USAGE ON SCHEMA public FROM PUBLIC;


--
-- Name: SCHEMA queue; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA queue TO rcm_owner_queue;
GRANT USAGE ON SCHEMA queue TO rcm_application;
GRANT USAGE ON SCHEMA queue TO rcm_owner_scope;
GRANT USAGE ON SCHEMA queue TO rcm_queue;
GRANT USAGE ON SCHEMA queue TO rcm_job_interactive;
GRANT USAGE ON SCHEMA queue TO rcm_job_normal;
GRANT USAGE ON SCHEMA queue TO rcm_job_bulk;


--
-- Name: SCHEMA settings; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA settings TO rcm_application;
GRANT USAGE ON SCHEMA settings TO rcm_emergency;


--
-- Name: SCHEMA short; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT USAGE ON SCHEMA short TO rcm_owner_short;


--
-- Name: LANGUAGE plpgsql; Type: ACL; Schema: -; Owner: postgres
--

REVOKE ALL ON LANGUAGE plpgsql FROM PUBLIC;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_tables;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_scope;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_audit;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_queue;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_files;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_session;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_access;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_notice;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_short;


--
-- Name: TABLE page; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.part_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(part_id) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.part_page_number; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(part_page_number) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.page_kind; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(page_kind) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.turn_corrected; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(turn_corrected) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.tilt_corrected; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(tilt_corrected) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.drawing_version; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(drawing_version) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.text_source; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(text_source) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.is_read_once; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(is_read_once) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.reading_confidence; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(reading_confidence) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.mask_state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(mask_state) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.restricted_kind; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(restricted_kind) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.is_protected; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(is_protected) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.masked_image; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(masked_image) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.image_hash; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(image_hash) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.unmasked_destroyed_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(unmasked_destroyed_at) ON TABLE files.page TO rcm_owner_files;


--
-- Name: COLUMN page.version; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(version) ON TABLE files.page TO rcm_owner_files;


--
-- Name: FUNCTION area_in_page(held files.page, area jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.area_in_page(held files.page, area jsonb) FROM PUBLIC;


--
-- Name: FUNCTION area_turned(area jsonb, turn integer, width integer, height integer); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.area_turned(area jsonb, turn integer, width integer, height integer) FROM PUBLIC;


--
-- Name: FUNCTION check_begin(received_file uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_begin(received_file uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_begin(received_file uuid) TO rcm_job_normal;


--
-- Name: FUNCTION check_fail(received_file uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_fail(received_file uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_fail(received_file uuid, reason text) TO rcm_job_normal;


--
-- Name: TABLE received_file; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.received_file TO rcm_owner_files;


--
-- Name: FUNCTION check_held(received_file uuid, checking boolean); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_held(received_file uuid, checking boolean) FROM PUBLIC;


--
-- Name: FUNCTION check_object(received_file uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_object(received_file uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_object(received_file uuid) TO rcm_job_normal;


--
-- Name: FUNCTION check_practice(held files.received_file); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_practice(held files.received_file) FROM PUBLIC;


--
-- Name: FUNCTION check_refuse(received_file uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_refuse(received_file uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_refuse(received_file uuid, reason text) TO rcm_job_normal;


--
-- Name: FUNCTION check_seal(received_file uuid, kind text, parts jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_seal(received_file uuid, kind text, parts jsonb) TO rcm_job_normal;


--
-- Name: FUNCTION check_wait(received_file uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.check_wait(received_file uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.check_wait(received_file uuid, reason text) TO rcm_job_normal;


--
-- Name: FUNCTION end_live_key(receipt uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.end_live_key(receipt uuid) FROM PUBLIC;


--
-- Name: FUNCTION erasure_due(); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.erasure_due() FROM PUBLIC;
GRANT ALL ON FUNCTION files.erasure_due() TO rcm_application;


--
-- Name: FUNCTION file_give_up(practice uuid, received_file uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.file_give_up(practice uuid, received_file uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.file_give_up(practice uuid, received_file uuid, reason text) TO rcm_application;


--
-- Name: FUNCTION flag_resolve(flag uuid, decision text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.flag_resolve(flag uuid, decision text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.flag_resolve(flag uuid, decision text) TO rcm_application;


--
-- Name: FUNCTION flags_of(practice uuid, part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.flags_of(practice uuid, part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.flags_of(practice uuid, part uuid) TO rcm_application;


--
-- Name: FUNCTION hold_guard(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.hold_guard() FROM PUBLIC;


--
-- Name: FUNCTION hold_lock(practice uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.hold_lock(practice uuid) FROM PUBLIC;


--
-- Name: FUNCTION hold_set(scope_kind text, practice uuid, part uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.hold_set(scope_kind text, practice uuid, part uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.hold_set(scope_kind text, practice uuid, part uuid, reason text) TO rcm_application;


--
-- Name: FUNCTION holds_copy(from_part uuid, to_parts uuid[]); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.holds_copy(from_part uuid, to_parts uuid[]) FROM PUBLIC;


--
-- Name: FUNCTION holds_of(practice uuid, after uuid, "limit" integer); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.holds_of(practice uuid, after uuid, "limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION files.holds_of(practice uuid, after uuid, "limit" integer) TO rcm_application;


--
-- Name: FUNCTION kind_decide(part uuid, kind text, decision text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.kind_decide(part uuid, kind text, decision text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.kind_decide(part uuid, kind text, decision text) TO rcm_application;


--
-- Name: FUNCTION kind_guard(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.kind_guard() FROM PUBLIC;


--
-- Name: TABLE part; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.part TO rcm_owner_files;


--
-- Name: FUNCTION kind_held(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.kind_held(part uuid) FROM PUBLIC;


--
-- Name: FUNCTION kind_move(held files.part, kind text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.kind_move(held files.part, kind text) FROM PUBLIC;


--
-- Name: FUNCTION kind_propose(part uuid, kind text, confidence numeric); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.kind_propose(part uuid, kind text, confidence numeric) FROM PUBLIC;
GRANT ALL ON FUNCTION files.kind_propose(part uuid, kind text, confidence numeric) TO rcm_job_normal;


--
-- Name: FUNCTION mask_allowed(practice uuid, held files.part); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_allowed(practice uuid, held files.part) FROM PUBLIC;


--
-- Name: FUNCTION mask_confirm(practice uuid, page uuid, proposal uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_confirm(practice uuid, page uuid, proposal uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.mask_confirm(practice uuid, page uuid, proposal uuid) TO rcm_application;


--
-- Name: FUNCTION mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION files.mask_correct(practice uuid, page uuid, proposal uuid, whole boolean, area jsonb) TO rcm_application;


--
-- Name: FUNCTION mask_covers(whole boolean, area jsonb, other_whole boolean, other jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_covers(whole boolean, area jsonb, other_whole boolean, other jsonb) FROM PUBLIC;


--
-- Name: TABLE page_mask; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: COLUMN page_mask.confirmed_by; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(confirmed_by) ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: COLUMN page_mask.confirmed_under; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(confirmed_under) ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: COLUMN page_mask.confirmed_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(confirmed_at) ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: COLUMN page_mask.change_request_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(change_request_id) ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: COLUMN page_mask.state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE files.page_mask TO rcm_owner_files;


--
-- Name: FUNCTION mask_drop(proposed files.page_mask, in_place uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_drop(proposed files.page_mask, in_place uuid) FROM PUBLIC;


--
-- Name: FUNCTION mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION files.mask_enlarge(practice uuid, page uuid, smaller uuid, whole boolean, area jsonb) TO rcm_application;


--
-- Name: FUNCTION mask_in_place(proposed files.page_mask, whole boolean, area jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_in_place(proposed files.page_mask, whole boolean, area jsonb) FROM PUBLIC;


--
-- Name: FUNCTION mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION files.mask_mark(practice uuid, page uuid, why text, whole boolean, area jsonb) TO rcm_application;


--
-- Name: FUNCTION mask_of(held files.page, mask uuid, state text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_of(held files.page, mask uuid, state text) FROM PUBLIC;


--
-- Name: FUNCTION mask_page(practice uuid, page uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_page(practice uuid, page uuid) FROM PUBLIC;


--
-- Name: FUNCTION mask_part_visible(held files.part); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_part_visible(held files.part) FROM PUBLIC;


--
-- Name: FUNCTION mask_put(held files.page, reason text, whole_page boolean, area jsonb, replaces uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_put(held files.page, reason text, whole_page boolean, area jsonb, replaces uuid) FROM PUBLIC;


--
-- Name: FUNCTION mask_settle(held files.page, done uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.mask_settle(held files.page, done uuid) FROM PUBLIC;


--
-- Name: FUNCTION masks_of(practice uuid, page uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.masks_of(practice uuid, page uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.masks_of(practice uuid, page uuid) TO rcm_application;


--
-- Name: FUNCTION object_record(received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.object_record(received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.object_record(received_file uuid, part uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) TO rcm_job_normal;


--
-- Name: FUNCTION page_keep_masked(page uuid, version integer, object uuid, image_hash bytea); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.page_keep_masked(page uuid, version integer, object uuid, image_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION files.page_keep_masked(page uuid, version integer, object uuid, image_hash bytea) TO rcm_application;


--
-- Name: FUNCTION page_mask_guard(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.page_mask_guard() FROM PUBLIC;


--
-- Name: FUNCTION page_open(page uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.page_open(page uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.page_open(page uuid) TO rcm_application;


--
-- Name: FUNCTION part_download(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_download(part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.part_download(part uuid) TO rcm_application;


--
-- Name: FUNCTION scope_checked(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_checked() FROM PUBLIC;


--
-- Name: FUNCTION scope_all(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_all() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_owner_notice;


--
-- Name: FUNCTION scope_kind(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_kind() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_session;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_access;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_owner_notice;


--
-- Name: FUNCTION scope_practices(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_practices() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_owner_notice;


--
-- Name: FUNCTION part_in_scope(state text, file_state_ok boolean, document_kind text, practice_id uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_in_scope(state text, file_state_ok boolean, document_kind text, practice_id uuid) FROM PUBLIC;


--
-- Name: FUNCTION part_open(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_open(part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.part_open(part uuid) TO rcm_application;


--
-- Name: FUNCTION part_remove(part uuid, version integer, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_remove(part uuid, version integer, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.part_remove(part uuid, version integer, reason text) TO rcm_application;


--
-- Name: FUNCTION part_restore(removal uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_restore(removal uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.part_restore(removal uuid) TO rcm_application;


--
-- Name: FUNCTION restricted_permission(kind text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.restricted_permission(kind text) FROM PUBLIC;


--
-- Name: FUNCTION scope_reaches(code text, practice uuid); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_reaches(code text, practice uuid) TO rcm_owner_access;


--
-- Name: FUNCTION part_visible(state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.part_visible(state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid) FROM PUBLIC;


--
-- Name: FUNCTION parts_count(practice uuid, states text[], kinds text[]); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.parts_count(practice uuid, states text[], kinds text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION files.parts_count(practice uuid, states text[], kinds text[]) TO rcm_application;


--
-- Name: FUNCTION parts_list(practice uuid, states text[], kinds text[], after uuid, "limit" integer); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.parts_list(practice uuid, states text[], kinds text[], after uuid, "limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION files.parts_list(practice uuid, states text[], kinds text[], after uuid, "limit" integer) TO rcm_application;


--
-- Name: FUNCTION read_begin(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_begin(part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.read_begin(part uuid) TO rcm_job_normal;


--
-- Name: FUNCTION read_fail(part uuid, reason text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_fail(part uuid, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.read_fail(part uuid, reason text) TO rcm_job_normal;


--
-- Name: FUNCTION read_held(part uuid, reading boolean); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_held(part uuid, reading boolean) FROM PUBLIC;


--
-- Name: FUNCTION read_object(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_object(part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.read_object(part uuid) TO rcm_job_normal;


--
-- Name: FUNCTION read_release(part uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_release(part uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.read_release(part uuid) TO rcm_application;


--
-- Name: FUNCTION read_store(part uuid, reading jsonb); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.read_store(part uuid, reading jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION files.read_store(part uuid, reading jsonb) TO rcm_job_normal;


--
-- Name: FUNCTION receipt_held(receipt uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.receipt_held(receipt uuid) FROM PUBLIC;


--
-- Name: FUNCTION receive_file(upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.receive_file(upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.receive_file(upload uuid, received_file uuid, object uuid, keyed_hash bytea, content_hash bytea, size bigint, file_name text) TO rcm_application;


--
-- Name: FUNCTION removal_allowed(practice uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.removal_allowed(practice uuid) FROM PUBLIC;


--
-- Name: FUNCTION removal_firm(); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.removal_firm() FROM PUBLIC;


--
-- Name: FUNCTION removals_of(practice uuid, "limit" integer); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.removals_of(practice uuid, "limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION files.removals_of(practice uuid, "limit" integer) TO rcm_application;


--
-- Name: FUNCTION retention_guard(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.retention_guard() FROM PUBLIC;


--
-- Name: FUNCTION retention_in_force(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.retention_in_force() FROM PUBLIC;


--
-- Name: FUNCTION retention_lengthen(kind text, years integer); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.retention_lengthen(kind text, years integer) FROM PUBLIC;
GRANT ALL ON FUNCTION files.retention_lengthen(kind text, years integer) TO rcm_application;


--
-- Name: FUNCTION retention_versions(kind text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.retention_versions(kind text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.retention_versions(kind text) TO rcm_application;


--
-- Name: FUNCTION retention_years(firm uuid, kind text); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.retention_years(firm uuid, kind text) FROM PUBLIC;
GRANT ALL ON FUNCTION files.retention_years(firm uuid, kind text) TO rcm_application;


--
-- Name: FUNCTION stored_object_state_guard(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.stored_object_state_guard() FROM PUBLIC;


--
-- Name: FUNCTION text_object_record(part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.text_object_record(part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION files.text_object_record(part uuid, page uuid, object_token uuid, size bigint, content_hash bytea, key_reference uuid) TO rcm_job_normal;


--
-- Name: FUNCTION text_version_in_force(); Type: ACL; Schema: files; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION files.text_version_in_force() FROM PUBLIC;


--
-- Name: FUNCTION ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval) FROM PUBLIC;
GRANT ALL ON FUNCTION files.ticket_issue(part uuid, hash bytea, file_hash bytea, lasts interval) TO rcm_application;


--
-- Name: FUNCTION ticket_take(practice uuid, hash bytea); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.ticket_take(practice uuid, hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION files.ticket_take(practice uuid, hash bytea) TO rcm_application;


--
-- Name: FUNCTION upload_bytes_awaited(); Type: ACL; Schema: files; Owner: rcm_owner_files
--

REVOKE ALL ON FUNCTION files.upload_bytes_awaited() FROM PUBLIC;
GRANT ALL ON FUNCTION files.upload_bytes_awaited() TO rcm_application;


--
-- Name: FUNCTION lo_close(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_close(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_creat(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_creat(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_create(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_create(oid) FROM PUBLIC;


--
-- Name: FUNCTION lo_from_bytea(oid, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;


--
-- Name: FUNCTION lo_get(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_get(oid) FROM PUBLIC;


--
-- Name: FUNCTION lo_get(oid, bigint, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_get(oid, bigint, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_lseek(integer, integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_lseek(integer, integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_lseek64(integer, bigint, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_lseek64(integer, bigint, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_open(oid, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_open(oid, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_put(oid, bigint, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_put(oid, bigint, bytea) FROM PUBLIC;


--
-- Name: FUNCTION lo_tell(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_tell(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_tell64(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_tell64(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_truncate(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_truncate(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_truncate64(integer, bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_truncate64(integer, bigint) FROM PUBLIC;


--
-- Name: FUNCTION lo_unlink(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_unlink(oid) FROM PUBLIC;


--
-- Name: FUNCTION loread(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.loread(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lowrite(integer, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lowrite(integer, bytea) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock(bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO rcm_migration;


--
-- Name: FUNCTION pg_advisory_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock(bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_unlock(bigint) TO rcm_migration;


--
-- Name: FUNCTION pg_advisory_unlock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_all(); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_all() FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer, integer) FROM PUBLIC;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer, integer) TO rcm_owner_queue;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer, integer) TO rcm_owner_files;


--
-- Name: FUNCTION pg_advisory_xact_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_cancel_backend(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_cancel_backend(integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_notify(text, text); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_notify(text, text) FROM PUBLIC;


--
-- Name: FUNCTION pg_terminate_backend(pid integer, timeout bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_terminate_backend(pid integer, timeout bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: TABLE operator_table_version; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.operator_table_version TO rcm_owner_scope;


--
-- Name: FUNCTION answering_version(list_key text, fact_day date, as_of_day date); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date) TO rcm_application;
GRANT ALL ON FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date) TO rcm_emergency;


--
-- Name: FUNCTION assignee_held(account uuid); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.assignee_held(account uuid) FROM PUBLIC;


--
-- Name: FUNCTION audit_action_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.audit_action_kept() FROM PUBLIC;


--
-- Name: FUNCTION audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text); Type: ACL; Schema: platform; Owner: rcm_owner_audit
--

REVOKE ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_application;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_owner_scope;
GRANT ALL ON FUNCTION platform.audit_append(action text, outcome text, practice uuid, record_type text, record uuid, patient uuid, page_number integer, records jsonb, version_before integer, version_after integer, content_hash bytea, second_person uuid, reason_code text, record_count integer, detail jsonb, session uuid, job uuid, source_address inet, country text) TO rcm_owner_access;


--
-- Name: FUNCTION audit_identifier(firm uuid, practice uuid, kind text, subject uuid); Type: ACL; Schema: platform; Owner: rcm_owner_audit
--

REVOKE ALL ON FUNCTION platform.audit_identifier(firm uuid, practice uuid, kind text, subject uuid) FROM PUBLIC;


--
-- Name: FUNCTION challenge_end(by uuid); Type: ACL; Schema: platform; Owner: rcm_owner_short
--

REVOKE ALL ON FUNCTION platform.challenge_end(by uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.challenge_end(by uuid) TO rcm_owner_scope;


--
-- Name: FUNCTION challenge_keep(kind text, challenge text, pre_session text); Type: ACL; Schema: platform; Owner: rcm_owner_short
--

REVOKE ALL ON FUNCTION platform.challenge_keep(kind text, challenge text, pre_session text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.challenge_keep(kind text, challenge text, pre_session text) TO rcm_sign_in;


--
-- Name: FUNCTION challenge_mark(kind text, challenge text, pre_session text, by uuid); Type: ACL; Schema: platform; Owner: rcm_owner_short
--

REVOKE ALL ON FUNCTION platform.challenge_mark(kind text, challenge text, pre_session text, by uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.challenge_mark(kind text, challenge text, pre_session text, by uuid) TO rcm_owner_scope;


--
-- Name: FUNCTION challenge_spend(kind text, challenge text, pre_session text); Type: ACL; Schema: platform; Owner: rcm_owner_short
--

REVOKE ALL ON FUNCTION platform.challenge_spend(kind text, challenge text, pre_session text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.challenge_spend(kind text, challenge text, pre_session text) TO rcm_owner_scope;


--
-- Name: FUNCTION local_instant(zone text, day date, at time without time zone); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) TO rcm_application;
GRANT ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) TO rcm_emergency;
GRANT ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.local_instant(zone text, day date, at time without time zone) TO rcm_job_bulk;


--
-- Name: FUNCTION scope_time_zone(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_time_zone() FROM PUBLIC;


--
-- Name: FUNCTION firm_midnight(day date); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.firm_midnight(day date) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_application;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_emergency;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.firm_midnight(day date) TO rcm_owner_access;


--
-- Name: FUNCTION local_date(zone text, at timestamp with time zone); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) TO rcm_application;
GRANT ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) TO rcm_emergency;
GRANT ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.local_date(zone text, at timestamp with time zone) TO rcm_job_bulk;


--
-- Name: FUNCTION firm_today(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.firm_today() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_application;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.firm_today() TO rcm_owner_access;


--
-- Name: FUNCTION holiday_day(list_key text, days date[], as_of_day date); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date) TO rcm_application;
GRANT ALL ON FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date) TO rcm_emergency;


--
-- Name: FUNCTION holiday_row_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.holiday_row_kept() FROM PUBLIC;


--
-- Name: FUNCTION invitation_again(invitation uuid); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.invitation_again(invitation uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.invitation_again(invitation uuid) TO rcm_application;


--
-- Name: FUNCTION invitation_change_checked(); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.invitation_change_checked() FROM PUBLIC;


--
-- Name: FUNCTION invitation_make(email_address text, role text); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.invitation_make(email_address text, role text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.invitation_make(email_address text, role text) TO rcm_application;


--
-- Name: FUNCTION invitation_revoke(invitation uuid); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.invitation_revoke(invitation uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.invitation_revoke(invitation uuid) TO rcm_application;


--
-- Name: FUNCTION invitation_sending(invitation uuid, token_hash bytea, code_hash text); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.invitation_sending(invitation uuid, token_hash bytea, code_hash text) FROM PUBLIC;


--
-- Name: TABLE invitation; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(id) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(firm_id) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.email_address; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(email_address) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(email_address) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.account_kind; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_kind) ON TABLE identity.invitation TO rcm_application;


--
-- Name: COLUMN invitation.role_code; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(role_code) ON TABLE identity.invitation TO rcm_application;


--
-- Name: COLUMN invitation.role_side; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(role_side) ON TABLE identity.invitation TO rcm_application;


--
-- Name: COLUMN invitation.invited_by; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(invited_by) ON TABLE identity.invitation TO rcm_application;


--
-- Name: COLUMN invitation.invited_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(invited_at) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(invited_at) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.token_hash; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(token_hash) ON TABLE identity.invitation TO rcm_owner_scope;
GRANT UPDATE(token_hash) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.code_hash; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(code_hash) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.attempts; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(attempts) ON TABLE identity.invitation TO rcm_application;
GRANT UPDATE(attempts) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.expires_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(expires_at) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(expires_at),UPDATE(expires_at) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(state),UPDATE(state) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: COLUMN invitation.account_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_id) ON TABLE identity.invitation TO rcm_application;


--
-- Name: COLUMN invitation.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(version) ON TABLE identity.invitation TO rcm_application;
GRANT SELECT(version),UPDATE(version) ON TABLE identity.invitation TO rcm_owner_access;


--
-- Name: FUNCTION invitation_token_known(token_hash bytea); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.invitation_token_known(token_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.invitation_token_known(token_hash bytea) TO rcm_owner_access;


--
-- Name: FUNCTION job_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.job_kept() FROM PUBLIC;


--
-- Name: FUNCTION job_opened(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.job_opened() FROM PUBLIC;


--
-- Name: FUNCTION job_practice_added(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.job_practice_added() FROM PUBLIC;


--
-- Name: FUNCTION job_practice_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.job_practice_kept() FROM PUBLIC;


--
-- Name: FUNCTION notice_open_of_self(delivery uuid); Type: ACL; Schema: platform; Owner: rcm_owner_notice
--

REVOKE ALL ON FUNCTION platform.notice_open_of_self(delivery uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.notice_open_of_self(delivery uuid) TO rcm_application;


--
-- Name: FUNCTION notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text); Type: ACL; Schema: platform; Owner: rcm_owner_notice
--

REVOKE ALL ON FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) TO rcm_application;
GRANT ALL ON FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid, event_count integer, event_date date, source_key text) TO rcm_job_bulk;


--
-- Name: FUNCTION notice_scope_checked(); Type: ACL; Schema: platform; Owner: rcm_owner_notice
--

REVOKE ALL ON FUNCTION platform.notice_scope_checked() FROM PUBLIC;


--
-- Name: FUNCTION notices_of_self(before uuid, page integer); Type: ACL; Schema: platform; Owner: rcm_owner_notice
--

REVOKE ALL ON FUNCTION platform.notices_of_self(before uuid, page integer) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.notices_of_self(before uuid, page integer) TO rcm_application;


--
-- Name: FUNCTION notices_unopened_of_self(); Type: ACL; Schema: platform; Owner: rcm_owner_notice
--

REVOKE ALL ON FUNCTION platform.notices_unopened_of_self() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.notices_unopened_of_self() TO rcm_application;


--
-- Name: FUNCTION operator_table_release(table_code text, version_number integer, second_person uuid, seen_sha256 text); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.operator_table_release(table_code text, version_number integer, second_person uuid, seen_sha256 text) FROM PUBLIC;


--
-- Name: TABLE holiday_list; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.holiday_list TO rcm_owner_scope;


--
-- Name: TABLE holiday_list_day; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.holiday_list_day TO rcm_owner_scope;


--
-- Name: FUNCTION operator_table_version_hash(version uuid); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.operator_table_version_hash(version uuid) FROM PUBLIC;


--
-- Name: FUNCTION operator_table_version_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.operator_table_version_kept() FROM PUBLIC;


--
-- Name: FUNCTION passkey_hold(passkey uuid); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.passkey_hold(passkey uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.passkey_hold(passkey uuid) TO rcm_owner_scope;


--
-- Name: FUNCTION platform_job_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.platform_job_kept() FROM PUBLIC;


--
-- Name: FUNCTION practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.practice_assign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.practice_unassign(account uuid, practice uuid, OUT assignment uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.practices_assign_all(account uuid, OUT assignment uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.practices_unassign_all(account uuid, OUT assignment uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION role_change_checked(account uuid, role text); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.role_change_checked(account uuid, role text) FROM PUBLIC;


--
-- Name: FUNCTION role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.role_end(account uuid, role text, OUT role_grant uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.role_give(account uuid, role text, OUT role_grant uuid, OUT changed boolean) TO rcm_application;


--
-- Name: FUNCTION role_holder_held(account uuid); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.role_holder_held(account uuid) FROM PUBLIC;


--
-- Name: FUNCTION scope_account(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_account() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_session;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_access;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_owner_notice;


--
-- Name: FUNCTION scope_begin(token text, OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text, OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[], OUT permissions text[], OUT marks text[], OUT abroad_firm boolean, OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_begin(token text, OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text, OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[], OUT permissions text[], OUT marks text[], OUT abroad_firm boolean, OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_begin(token text, OUT session_id uuid, OUT account_id uuid, OUT firm_id uuid, OUT firm_state text, OUT restricted_administration boolean, OUT every_practice boolean, OUT practices uuid[], OUT permissions text[], OUT marks text[], OUT abroad_firm boolean, OUT abroad_practices uuid[], OUT last_authenticated_at timestamp with time zone) TO rcm_application;


--
-- Name: FUNCTION scope_begin_platform_step(step uuid, token bytea); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_begin_platform_step(step uuid, token bytea) FROM PUBLIC;


--
-- Name: FUNCTION scope_begin_step(step uuid, token bytea); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_begin_step(step uuid, token bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_begin_step(step uuid, token bytea) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_begin_step(step uuid, token bytea) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_begin_step(step uuid, token bytea) TO rcm_job_bulk;


--
-- Name: FUNCTION scope_firm(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_firm() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_session;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_access;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_owner_notice;


--
-- Name: FUNCTION scope_has(code text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_has(code text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_owner_files;


--
-- Name: FUNCTION scope_is_of_staff(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_is_of_staff() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_is_of_staff() TO rcm_owner_files;


--
-- Name: FUNCTION scope_key_renew(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_key_renew() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_key_renew() TO rcm_migration;


--
-- Name: FUNCTION scope_list(listed text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_list(listed text) FROM PUBLIC;


--
-- Name: FUNCTION scope_origin(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_origin() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_owner_session;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_owner_access;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_owner_notice;


--
-- Name: FUNCTION scope_purpose(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_purpose() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_job_bulk;


--
-- Name: FUNCTION scope_session(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_session() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_emergency;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_job_interactive;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_job_normal;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_job_bulk;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_owner_audit;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_owner_queue;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_owner_files;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_owner_session;
GRANT ALL ON FUNCTION platform.scope_session() TO rcm_owner_access;


--
-- Name: FUNCTION scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], marks text[], session uuid, purpose text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], marks text[], session uuid, purpose text) FROM PUBLIC;


--
-- Name: FUNCTION session_add(passkey uuid, counter bigint, backup_state boolean, token_hash bytea, over uuid, source_address inet, device_type text); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.session_add(passkey uuid, counter bigint, backup_state boolean, token_hash bytea, over uuid, source_address inet, device_type text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_add(passkey uuid, counter bigint, backup_state boolean, token_hash bytea, over uuid, source_address inet, device_type text) TO rcm_owner_scope;


--
-- Name: FUNCTION session_end(which uuid); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.session_end(which uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_end(which uuid) TO rcm_application;
GRANT ALL ON FUNCTION platform.session_end(which uuid) TO rcm_emergency;


--
-- Name: FUNCTION session_end_at_limit(session uuid); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.session_end_at_limit(session uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_end_at_limit(session uuid) TO rcm_owner_scope;


--
-- Name: FUNCTION session_limit(started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_minutes smallint, moment timestamp with time zone); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.session_limit(started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_minutes smallint, moment timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_limit(started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_minutes smallint, moment timestamp with time zone) TO rcm_owner_session;


--
-- Name: FUNCTION session_open(credential text, counter bigint, backup_state boolean, token text, old_token text, source_address inet, device_type text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.session_open(credential text, counter bigint, backup_state boolean, token text, old_token text, source_address inet, device_type text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_open(credential text, counter bigint, backup_state boolean, token text, old_token text, source_address inet, device_type text) TO rcm_sign_in;


--
-- Name: FUNCTION session_resolve(token text, host text, activity boolean); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.session_resolve(token text, host text, activity boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.session_resolve(token text, host text, activity boolean) TO rcm_resolve;


--
-- Name: FUNCTION session_scope_checked(); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.session_scope_checked() FROM PUBLIC;


--
-- Name: FUNCTION sessions_end_of(account uuid); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.sessions_end_of(account uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.sessions_end_of(account uuid) TO rcm_application;
GRANT ALL ON FUNCTION platform.sessions_end_of(account uuid) TO rcm_emergency;


--
-- Name: FUNCTION sessions_of_self(); Type: ACL; Schema: platform; Owner: rcm_owner_session
--

REVOKE ALL ON FUNCTION platform.sessions_of_self() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.sessions_of_self() TO rcm_application;
GRANT ALL ON FUNCTION platform.sessions_of_self() TO rcm_emergency;


--
-- Name: FUNCTION sign_in_begin(credential text, challenge text, pre_session text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.sign_in_begin(credential text, challenge text, pre_session text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.sign_in_begin(credential text, challenge text, pre_session text) TO rcm_sign_in;


--
-- Name: FUNCTION sign_in_ended(credential text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.sign_in_ended(credential text) FROM PUBLIC;


--
-- Name: FUNCTION sign_in_failed(credential text, why text, source_address inet); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.sign_in_failed(credential text, why text, source_address inet) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.sign_in_failed(credential text, why text, source_address inet) TO rcm_sign_in;


--
-- Name: FUNCTION sign_in_refused(why text, source_address inet); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.sign_in_refused(why text, source_address inet) FROM PUBLIC;


--
-- Name: FUNCTION signer_hold(account uuid); Type: ACL; Schema: platform; Owner: rcm_owner_access
--

REVOKE ALL ON FUNCTION platform.signer_hold(account uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.signer_hold(account uuid) TO rcm_owner_scope;


--
-- Name: FUNCTION step_cause(step uuid, hash bytea); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.step_cause(step uuid, hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.step_cause(step uuid, hash bytea) TO rcm_owner_queue;


--
-- Name: FUNCTION step_kept(); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.step_kept() FROM PUBLIC;


--
-- Name: FUNCTION uuid7_floor(instant timestamp with time zone); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.uuid7_floor(instant timestamp with time zone) FROM PUBLIC;


--
-- Name: FUNCTION enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) TO rcm_application;
GRANT ALL ON FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.enqueue(job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) TO rcm_job_bulk;


--
-- Name: FUNCTION enqueue_platform(purpose text, run text, concerned_firm uuid, recurring boolean, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.enqueue_platform(purpose text, run text, concerned_firm uuid, recurring boolean, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) FROM PUBLIC;


--
-- Name: FUNCTION extend(ids uuid[], tokens bytea[]); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.extend(ids uuid[], tokens bytea[]) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.extend(ids uuid[], tokens bytea[]) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.extend(ids uuid[], tokens bytea[]) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.extend(ids uuid[], tokens bytea[]) TO rcm_job_bulk;


--
-- Name: FUNCTION job_open(purpose text, all_practices boolean, practices uuid[], step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.job_open(purpose text, all_practices boolean, practices uuid[], step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.job_open(purpose text, all_practices boolean, practices uuid[], step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) TO rcm_application;


--
-- Name: FUNCTION job_settle(n integer); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.job_settle(n integer) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.job_settle(n integer) TO rcm_queue;


--
-- Name: FUNCTION job_stop(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.job_stop(step uuid, token bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.job_stop(step uuid, token bytea) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.job_stop(step uuid, token bytea) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.job_stop(step uuid, token bytea) TO rcm_job_bulk;


--
-- Name: FUNCTION lease_time(); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.lease_time() FROM PUBLIC;


--
-- Name: FUNCTION platform_job_drop(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_job_drop(step uuid, token bytea) FROM PUBLIC;


--
-- Name: FUNCTION platform_job_settle(n integer); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_job_settle(n integer) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.platform_job_settle(n integer) TO rcm_queue;


--
-- Name: FUNCTION platform_step_fail(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_step_fail(step uuid, token bytea) FROM PUBLIC;


--
-- Name: FUNCTION platform_step_finish(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_step_finish(step uuid, token bytea) FROM PUBLIC;


--
-- Name: FUNCTION platform_step_hold(step uuid, hash bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_step_hold(step uuid, hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.platform_step_hold(step uuid, hash bytea) TO rcm_owner_scope;


--
-- Name: FUNCTION platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) FROM PUBLIC;


--
-- Name: FUNCTION step_add(firm uuid, job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_add(firm uuid, job uuid, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) FROM PUBLIC;


--
-- Name: FUNCTION step_fail(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_fail(step uuid, token bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.step_fail(step uuid, token bytea) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.step_fail(step uuid, token bytea) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.step_fail(step uuid, token bytea) TO rcm_job_bulk;


--
-- Name: FUNCTION step_finish(step uuid, token bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_finish(step uuid, token bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.step_finish(step uuid, token bytea) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.step_finish(step uuid, token bytea) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.step_finish(step uuid, token bytea) TO rcm_job_bulk;


--
-- Name: FUNCTION step_hold(step uuid, hash bytea); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_hold(step uuid, hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.step_hold(step uuid, hash bytea) TO rcm_owner_scope;


--
-- Name: TABLE step_kind; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE queue.step_kind TO rcm_owner_queue;


--
-- Name: COLUMN step_kind.code; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(code) ON TABLE queue.step_kind TO rcm_owner_scope;


--
-- Name: COLUMN step_kind.role; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(role) ON TABLE queue.step_kind TO rcm_owner_scope;


--
-- Name: COLUMN step_kind.purpose_from; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(purpose_from) ON TABLE queue.step_kind TO rcm_owner_scope;


--
-- Name: FUNCTION step_is_right(side text, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_is_right(side text, step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone, priority smallint) FROM PUBLIC;


--
-- Name: FUNCTION step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamp with time zone) FROM PUBLIC;


--
-- Name: FUNCTION step_retry(step uuid, token bytea, wait_seconds integer, counted boolean); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) TO rcm_job_interactive;
GRANT ALL ON FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) TO rcm_job_normal;
GRANT ALL ON FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean) TO rcm_job_bulk;


--
-- Name: FUNCTION steps_used_up(firm_steps uuid[], platform_steps uuid[]); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.steps_used_up(firm_steps uuid[], platform_steps uuid[]) FROM PUBLIC;


--
-- Name: FUNCTION sweep(n integer); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.sweep(n integer) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.sweep(n integer) TO rcm_queue;


--
-- Name: FUNCTION take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer); Type: ACL; Schema: queue; Owner: rcm_owner_queue
--

REVOKE ALL ON FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer) FROM PUBLIC;
GRANT ALL ON FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer) TO rcm_queue;


--
-- Name: TABLE action; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE audit.action TO rcm_application;
GRANT SELECT ON TABLE audit.action TO rcm_owner_audit;


--
-- Name: TABLE event; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE audit.event TO rcm_owner_audit;


--
-- Name: TABLE event_record; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE audit.event_record TO rcm_owner_audit;


--
-- Name: TABLE event_unsealed; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE audit.event_unsealed TO rcm_owner_audit;


--
-- Name: TABLE identity_record; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE audit.identity_record TO rcm_owner_audit;


--
-- Name: COLUMN identity_record.firm_id; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE audit.identity_record TO rcm_owner_audit;


--
-- Name: COLUMN identity_record.internal_identifier; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT(internal_identifier) ON TABLE audit.identity_record TO rcm_owner_audit;


--
-- Name: COLUMN identity_record.subject_type; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT(subject_type) ON TABLE audit.identity_record TO rcm_owner_audit;


--
-- Name: COLUMN identity_record.subject_id; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT(subject_id) ON TABLE audit.identity_record TO rcm_owner_audit;


--
-- Name: TABLE reason_code; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE audit.reason_code TO rcm_application;
GRANT SELECT ON TABLE audit.reason_code TO rcm_owner_audit;


--
-- Name: TABLE record_type; Type: ACL; Schema: audit; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE audit.record_type TO rcm_application;
GRANT SELECT ON TABLE audit.record_type TO rcm_owner_audit;


--
-- Name: TABLE classification_and_link; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.classification_and_link TO rcm_owner_files;


--
-- Name: TABLE confirmed_word; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.confirmed_word TO rcm_owner_files;


--
-- Name: TABLE legal_hold; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.legal_hold TO rcm_owner_files;


--
-- Name: TABLE received_file_live_key; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.received_file_live_key TO rcm_owner_files;


--
-- Name: TABLE refused_file_record; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.refused_file_record TO rcm_owner_files;


--
-- Name: TABLE removal; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.removal TO rcm_owner_files;


--
-- Name: TABLE retention_rule; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.retention_rule TO rcm_owner_files;


--
-- Name: TABLE stored_object; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE files.stored_object TO rcm_application;
GRANT INSERT ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.firm_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(firm_id) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(firm_id) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.practice_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(practice_id) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(practice_id) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.owner_type; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(owner_type) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(owner_type) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.owner_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(owner_id) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(owner_id) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.object_token; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(object_token) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(object_token) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.size; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(size) ON TABLE files.stored_object TO rcm_application;


--
-- Name: COLUMN stored_object.content_hash; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(content_hash) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(content_hash) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.key_reference; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(key_reference) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(key_reference) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: COLUMN stored_object.last_checked_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(last_checked_at) ON TABLE files.stored_object TO rcm_application;


--
-- Name: COLUMN stored_object.state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE files.stored_object TO rcm_application;
GRANT SELECT(state),UPDATE(state) ON TABLE files.stored_object TO rcm_owner_files;


--
-- Name: TABLE text_flag; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: COLUMN text_flag.decision; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(decision) ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: COLUMN text_flag.resolved_by; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(resolved_by) ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: COLUMN text_flag.resolved_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(resolved_at) ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: COLUMN text_flag.state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: COLUMN text_flag.version; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(version) ON TABLE files.text_flag TO rcm_owner_files;


--
-- Name: TABLE text_page; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.text_page TO rcm_owner_files;


--
-- Name: TABLE text_version; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.text_version TO rcm_owner_files;


--
-- Name: TABLE text_version_page; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.text_version_page TO rcm_owner_files;


--
-- Name: TABLE text_version_state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE files.text_version_state TO rcm_owner_files;


--
-- Name: COLUMN text_version_state.state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE files.text_version_state TO rcm_owner_files;


--
-- Name: COLUMN text_version_state.changed_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(changed_at) ON TABLE files.text_version_state TO rcm_owner_files;


--
-- Name: TABLE ticket; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE files.ticket TO rcm_owner_files;


--
-- Name: TABLE upload; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE files.upload TO rcm_application;
GRANT SELECT ON TABLE files.upload TO rcm_owner_files;


--
-- Name: COLUMN upload.firm_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(firm_id) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.account_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(account_id) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.practice_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(practice_id) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.declared_size; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT INSERT(declared_size) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.bytes_stored; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(bytes_stored) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.received_file_id; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(received_file_id) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.state; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE files.upload TO rcm_application;


--
-- Name: COLUMN upload.ended_at; Type: ACL; Schema: files; Owner: rcm_owner_tables
--

GRANT UPDATE(ended_at) ON TABLE files.upload TO rcm_application;


--
-- Name: TABLE account; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.account TO rcm_application;


--
-- Name: COLUMN account.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.account TO rcm_owner_scope;
GRANT SELECT(id) ON TABLE identity.account TO rcm_owner_session;
GRANT SELECT(id) ON TABLE identity.account TO rcm_owner_access;
GRANT SELECT(id) ON TABLE identity.account TO rcm_owner_notice;


--
-- Name: COLUMN account.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.account TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.account TO rcm_owner_session;
GRANT SELECT(firm_id) ON TABLE identity.account TO rcm_owner_access;
GRANT SELECT(firm_id) ON TABLE identity.account TO rcm_owner_notice;


--
-- Name: COLUMN account.kind; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(kind) ON TABLE identity.account TO rcm_owner_scope;
GRANT SELECT(kind) ON TABLE identity.account TO rcm_owner_access;
GRANT SELECT(kind) ON TABLE identity.account TO rcm_owner_notice;


--
-- Name: COLUMN account.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.account TO rcm_owner_scope;
GRANT SELECT(state) ON TABLE identity.account TO rcm_owner_access;
GRANT SELECT(state) ON TABLE identity.account TO rcm_owner_notice;


--
-- Name: COLUMN account.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(version) ON TABLE identity.account TO rcm_owner_access;


--
-- Name: TABLE firm; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.firm TO rcm_application;


--
-- Name: COLUMN firm.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.firm TO rcm_owner_scope;
GRANT SELECT(id) ON TABLE identity.firm TO rcm_owner_session;
GRANT SELECT(id) ON TABLE identity.firm TO rcm_owner_access;


--
-- Name: COLUMN firm.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.firm TO rcm_owner_scope;
GRANT SELECT(state) ON TABLE identity.firm TO rcm_owner_access;


--
-- Name: COLUMN firm.restricted_administration; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(restricted_administration) ON TABLE identity.firm TO rcm_owner_scope;


--
-- Name: COLUMN firm.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(version) ON TABLE identity.firm TO rcm_owner_access;


--
-- Name: COLUMN firm.time_zone; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(time_zone) ON TABLE identity.firm TO rcm_owner_scope;


--
-- Name: COLUMN firm.idle_limit_minutes; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(idle_limit_minutes) ON TABLE identity.firm TO rcm_owner_scope;
GRANT SELECT(idle_limit_minutes) ON TABLE identity.firm TO rcm_owner_session;


--
-- Name: TABLE job; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE identity.job TO rcm_owner_queue;
GRANT SELECT ON TABLE identity.job TO rcm_owner_scope;


--
-- Name: COLUMN job.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.job TO rcm_owner_audit;


--
-- Name: COLUMN job.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.job TO rcm_owner_audit;


--
-- Name: COLUMN job.started_by; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(started_by) ON TABLE identity.job TO rcm_owner_audit;


--
-- Name: TABLE job_practice; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE identity.job_practice TO rcm_owner_queue;


--
-- Name: COLUMN job_practice.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.job_practice TO rcm_owner_scope;


--
-- Name: COLUMN job_practice.job_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(job_id) ON TABLE identity.job_practice TO rcm_owner_scope;


--
-- Name: COLUMN job_practice.practice_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(practice_id) ON TABLE identity.job_practice TO rcm_owner_scope;


--
-- Name: TABLE location_setting; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.location_setting TO rcm_application;


--
-- Name: COLUMN location_setting.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN location_setting.level; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(level) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN location_setting.practice_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(practice_id) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN location_setting.matter; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(matter) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN location_setting.allowed; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(allowed) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN location_setting.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.location_setting TO rcm_owner_scope;


--
-- Name: COLUMN passkey.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.passkey TO rcm_owner_scope;
GRANT SELECT(id) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.passkey TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.account_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_id) ON TABLE identity.passkey TO rcm_owner_scope;
GRANT SELECT(account_id) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.credential_identifier; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(credential_identifier) ON TABLE identity.passkey TO rcm_owner_scope;


--
-- Name: COLUMN passkey.public_key; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(public_key) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.signature_count; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(signature_count),UPDATE(signature_count) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.backup_eligible; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(backup_eligible) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.backup_state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(backup_state) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.last_used_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(last_used_at) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: COLUMN passkey.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(version),UPDATE(version) ON TABLE identity.passkey TO rcm_owner_session;


--
-- Name: TABLE permission; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.permission TO rcm_application;
GRANT SELECT ON TABLE identity.permission TO rcm_owner_scope;


--
-- Name: COLUMN permission.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.permission TO rcm_owner_access;


--
-- Name: COLUMN permission.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.permission TO rcm_owner_access;


--
-- Name: COLUMN permission.second_person; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(second_person) ON TABLE identity.permission TO rcm_owner_access;


--
-- Name: TABLE permission_key; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.permission_key TO rcm_application;
GRANT SELECT ON TABLE identity.permission_key TO rcm_owner_scope;


--
-- Name: TABLE platform_job; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE identity.platform_job TO rcm_owner_queue;
GRANT SELECT ON TABLE identity.platform_job TO rcm_owner_scope;


--
-- Name: TABLE practice; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.practice TO rcm_application;


--
-- Name: COLUMN practice.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.practice TO rcm_owner_audit;
GRANT SELECT(id) ON TABLE identity.practice TO rcm_owner_queue;
GRANT SELECT(id) ON TABLE identity.practice TO rcm_owner_scope;
GRANT SELECT(id) ON TABLE identity.practice TO rcm_owner_access;


--
-- Name: COLUMN practice.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.practice TO rcm_owner_audit;
GRANT SELECT(firm_id) ON TABLE identity.practice TO rcm_owner_queue;
GRANT SELECT(firm_id) ON TABLE identity.practice TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.practice TO rcm_owner_access;


--
-- Name: COLUMN practice.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.practice TO rcm_owner_scope;


--
-- Name: TABLE practice_assignment; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.practice_assignment TO rcm_application;
GRANT INSERT ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.practice_assignment TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.account_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_id) ON TABLE identity.practice_assignment TO rcm_owner_scope;
GRANT SELECT(account_id) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.all_practices; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(all_practices) ON TABLE identity.practice_assignment TO rcm_owner_scope;
GRANT SELECT(all_practices) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.practice_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(practice_id) ON TABLE identity.practice_assignment TO rcm_owner_scope;
GRANT SELECT(practice_id) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.practice_assignment TO rcm_owner_scope;
GRANT SELECT(state),UPDATE(state) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.ended_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(ended_at) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: COLUMN practice_assignment.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(version),UPDATE(version) ON TABLE identity.practice_assignment TO rcm_owner_access;


--
-- Name: TABLE role; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.role TO rcm_application;
GRANT SELECT ON TABLE identity.role TO rcm_owner_scope;


--
-- Name: COLUMN role.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.role TO rcm_owner_access;


--
-- Name: COLUMN role.code; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(code) ON TABLE identity.role TO rcm_owner_access;


--
-- Name: COLUMN role.release; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(release) ON TABLE identity.role TO rcm_owner_access;


--
-- Name: COLUMN role.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.role TO rcm_owner_access;


--
-- Name: TABLE role_grant; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.role_grant TO rcm_application;
GRANT INSERT ON TABLE identity.role_grant TO rcm_owner_access;


--
-- Name: COLUMN role_grant.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.role_grant TO rcm_owner_access;


--
-- Name: COLUMN role_grant.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.role_grant TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.role_grant TO rcm_owner_audit;
GRANT SELECT(firm_id) ON TABLE identity.role_grant TO rcm_owner_access;
GRANT SELECT(firm_id) ON TABLE identity.role_grant TO rcm_owner_notice;


--
-- Name: COLUMN role_grant.account_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_id) ON TABLE identity.role_grant TO rcm_owner_scope;
GRANT SELECT(account_id) ON TABLE identity.role_grant TO rcm_owner_audit;
GRANT SELECT(account_id) ON TABLE identity.role_grant TO rcm_owner_access;
GRANT SELECT(account_id) ON TABLE identity.role_grant TO rcm_owner_notice;


--
-- Name: COLUMN role_grant.account_kind; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_kind) ON TABLE identity.role_grant TO rcm_owner_scope;


--
-- Name: COLUMN role_grant.role_code; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(role_code) ON TABLE identity.role_grant TO rcm_owner_scope;
GRANT SELECT(role_code) ON TABLE identity.role_grant TO rcm_owner_audit;
GRANT SELECT(role_code) ON TABLE identity.role_grant TO rcm_owner_access;
GRANT SELECT(role_code) ON TABLE identity.role_grant TO rcm_owner_notice;


--
-- Name: COLUMN role_grant.role_side; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(role_side) ON TABLE identity.role_grant TO rcm_owner_scope;


--
-- Name: COLUMN role_grant.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.role_grant TO rcm_owner_scope;
GRANT SELECT(state) ON TABLE identity.role_grant TO rcm_owner_audit;
GRANT SELECT(state),UPDATE(state) ON TABLE identity.role_grant TO rcm_owner_access;
GRANT SELECT(state) ON TABLE identity.role_grant TO rcm_owner_notice;


--
-- Name: COLUMN role_grant.ended_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(ended_at) ON TABLE identity.role_grant TO rcm_owner_access;


--
-- Name: COLUMN role_grant.version; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(version),UPDATE(version) ON TABLE identity.role_grant TO rcm_owner_access;


--
-- Name: TABLE role_key; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.role_key TO rcm_application;
GRANT SELECT ON TABLE identity.role_key TO rcm_owner_scope;


--
-- Name: COLUMN role_key.code; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(code) ON TABLE identity.role_key TO rcm_owner_access;


--
-- Name: COLUMN role_key.side; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(side) ON TABLE identity.role_key TO rcm_owner_access;


--
-- Name: TABLE role_permission; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE identity.role_permission TO rcm_application;
GRANT SELECT ON TABLE identity.role_permission TO rcm_owner_scope;


--
-- Name: COLUMN role_permission.role_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(role_id) ON TABLE identity.role_permission TO rcm_owner_access;


--
-- Name: COLUMN role_permission.permission_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(permission_id) ON TABLE identity.role_permission TO rcm_owner_access;


--
-- Name: COLUMN role_permission.second_person; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(second_person) ON TABLE identity.role_permission TO rcm_owner_access;


--
-- Name: TABLE session; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT INSERT ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(id) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.firm_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(firm_id) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.account_id; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(account_id) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(account_id) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.identifier_hash; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(identifier_hash) ON TABLE identity.session TO rcm_owner_scope;


--
-- Name: COLUMN session.started_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(started_at) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(started_at) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.last_activity_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(last_activity_at),UPDATE(last_activity_at) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(last_activity_at) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.last_authenticated_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(last_authenticated_at) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(last_authenticated_at) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.state; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE identity.session TO rcm_owner_scope;
GRANT SELECT(state),UPDATE(state) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.ended_at; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(ended_at) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.sign_in_method; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(sign_in_method) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.device_type; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(device_type) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.approximate_location; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT SELECT(approximate_location) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: COLUMN session.end_cause; Type: ACL; Schema: identity; Owner: rcm_owner_tables
--

GRANT UPDATE(end_cause) ON TABLE identity.session TO rcm_owner_session;


--
-- Name: TABLE delivery; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE notice.delivery TO rcm_owner_notice;


--
-- Name: COLUMN delivery.opened_at; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT UPDATE(opened_at) ON TABLE notice.delivery TO rcm_owner_notice;


--
-- Name: COLUMN delivery.state; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT UPDATE(state) ON TABLE notice.delivery TO rcm_owner_notice;


--
-- Name: COLUMN delivery.version; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT UPDATE(version) ON TABLE notice.delivery TO rcm_owner_notice;


--
-- Name: TABLE kind_recipient; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE notice.kind_recipient TO rcm_owner_notice;


--
-- Name: TABLE notification; Type: ACL; Schema: notice; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE notice.notification TO rcm_owner_notice;


--
-- Name: TABLE operation; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.operation TO rcm_application;
GRANT SELECT ON TABLE platform.operation TO rcm_emergency;


--
-- Name: COLUMN operation.name; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT(name) ON TABLE platform.operation TO rcm_owner_queue;


--
-- Name: COLUMN operation.permissions; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT(permissions) ON TABLE platform.operation TO rcm_owner_queue;


--
-- Name: COLUMN operation.proof; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT(proof) ON TABLE platform.operation TO rcm_owner_queue;


--
-- Name: COLUMN operation.second_person; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT(second_person) ON TABLE platform.operation TO rcm_owner_queue;


--
-- Name: TABLE operator_table; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.operator_table TO rcm_owner_scope;


--
-- Name: TABLE request_key; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.request_key TO rcm_application;


--
-- Name: COLUMN request_key.firm_id; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(firm_id) ON TABLE platform.request_key TO rcm_application;


--
-- Name: COLUMN request_key.account_id; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(account_id) ON TABLE platform.request_key TO rcm_application;


--
-- Name: COLUMN request_key.key_hash; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(key_hash) ON TABLE platform.request_key TO rcm_application;


--
-- Name: COLUMN request_key.operation; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(operation) ON TABLE platform.request_key TO rcm_application;


--
-- Name: COLUMN request_key.input_hash; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(input_hash) ON TABLE platform.request_key TO rcm_application;


--
-- Name: TABLE request_key_outcome; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: COLUMN request_key_outcome.firm_id; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(firm_id) ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: COLUMN request_key_outcome.account_id; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(account_id) ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: COLUMN request_key_outcome.key_hash; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(key_hash) ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: COLUMN request_key_outcome.outcome; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(outcome) ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: COLUMN request_key_outcome.made; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT INSERT(made) ON TABLE platform.request_key_outcome TO rcm_application;


--
-- Name: TABLE schema_migration; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE platform.schema_migration TO rcm_migration;


--
-- Name: TABLE platform_step; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE queue.platform_step TO rcm_owner_queue;


--
-- Name: COLUMN platform_step.id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.firm_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.platform_job_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(platform_job_id) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.step_kind; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(step_kind) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.subject_kind; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(subject_kind) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.subject_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(subject_id) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.lease_hash; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(lease_hash) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: COLUMN platform_step.state; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE queue.platform_step TO rcm_owner_scope;


--
-- Name: TABLE step; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE queue.step TO rcm_owner_queue;


--
-- Name: COLUMN step.id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(id) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.firm_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(firm_id) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.job_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(job_id) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.step_kind; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(step_kind) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.purpose; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(purpose) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.subject_kind; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(subject_kind) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.subject_id; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(subject_id) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.lease_hash; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(lease_hash) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: COLUMN step.state; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT(state) ON TABLE queue.step TO rcm_owner_scope;


--
-- Name: TABLE turn; Type: ACL; Schema: queue; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE queue.turn TO rcm_owner_queue;


--
-- Name: TABLE setting; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT SELECT ON TABLE settings.setting TO rcm_application;
GRANT SELECT ON TABLE settings.setting TO rcm_emergency;


--
-- Name: COLUMN setting.firm_id; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(firm_id) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.key; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(key) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.practice_id; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(practice_id) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.value; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(value) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.version; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(version) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.replaced_version; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(replaced_version) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.weakens; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(weakens) ON TABLE settings.setting TO rcm_application;


--
-- Name: COLUMN setting.reason; Type: ACL; Schema: settings; Owner: rcm_owner_tables
--

GRANT INSERT(reason) ON TABLE settings.setting TO rcm_application;


--
-- Name: TABLE challenge; Type: ACL; Schema: short; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE short.challenge TO rcm_owner_short;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_access
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_access REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_audit
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_audit REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_files
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_files REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_notice
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_notice REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_queue
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_queue REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_scope
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_scope REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_session
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_session REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_short
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_short REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_tables
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_tables REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- PostgreSQL database dump complete
--


