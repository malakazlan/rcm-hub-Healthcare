-- owner: rcm_owner_scope
-- migrate:up
-- How a firm reads a shipped table (record 049): it holds no right on one, and these two
-- answer from released versions only. Both take days and no instants: the caller has
-- turned an instant into the local day of the firm (record 038). They are owned as the
-- readers of the scope are, because nothing runs with the rights of the owner of tables.

-- The version of a table that answers for the day of a fact, as of another day: released,
-- applying, covering; of these the latest coverage, one without days last, and then the
-- highest version. Null when none does: there is no fall back to one that does not cover.
CREATE FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date)
  RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN (
    SELECT v.id
      FROM platform.operator_table_version AS v
     WHERE v.operator_table = answering_version.list_key AND v.state = 'released'
       AND v.applies_from <= answering_version.as_of_day
       AND answering_version.fact_day IS NOT NULL
       AND (v.covers_from IS NULL
            OR answering_version.fact_day BETWEEN v.covers_from AND v.covers_to)
     ORDER BY v.covers_from DESC NULLS LAST, v.version DESC
     LIMIT 1);

-- For each day given, in the order given: the version that answers, whether the day is a
-- holiday in it, whatever the year of the list that holds it, and the item that says so:
-- the list that holds the day (the earlier, when two do), or the list of its year for a
-- "no". Null is unknown and never "no": no version answers, or the version has no list for
-- the year of the day. The last day of a year can be the holiday of a 1 January, so without
-- the next year's list it is unknown too. Call it once in a statement, with every day.
CREATE FUNCTION platform.holiday_day(list_key text, days date[], as_of_day date)
  RETURNS TABLE (day date, version uuid, is_holiday boolean, item_key text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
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
GRANT EXECUTE ON FUNCTION platform.answering_version(text, date, date),
  platform.holiday_day(text, date[], date) TO rcm_application, rcm_emergency;
-- migrate:down
