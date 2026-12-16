-- 149_tts_rate_limit.sql
-- Per-member hourly limit for the paid read-aloud voice (/api/tts), so one account cannot run up the
-- Azure bill. The app calls tts_rate_check() before every fresh synthesis. Safe to run again.

CREATE TABLE IF NOT EXISTS public.tts_usage (
  user_id uuid NOT NULL,
  hour    timestamptz NOT NULL,
  hits    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, hour)
);

ALTER TABLE public.tts_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tts_usage FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.tts_rate_check(p_limit integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  uid uuid := auth.uid();
  h   timestamptz := date_trunc('hour', now());
  n   integer;
BEGIN
  IF uid IS NULL THEN RETURN false; END IF;
  INSERT INTO public.tts_usage (user_id, hour, hits) VALUES (uid, h, 1)
  ON CONFLICT (user_id, hour) DO UPDATE SET hits = public.tts_usage.hits + 1
  RETURNING hits INTO n;
  IF n = 1 THEN
    DELETE FROM public.tts_usage WHERE hour < now() - interval '2 days';
  END IF;
  RETURN n <= p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.tts_rate_check(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tts_rate_check(integer) TO authenticated;
