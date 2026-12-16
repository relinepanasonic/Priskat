-- Weekly security review (2026-12-07): the view community_posts_with_authors ran with its owner's rights,
-- so it skipped Row Level Security on community_posts and profiles for anyone who could query it.
-- security_invoker makes it obey the caller's own RLS instead. The app does not query this view anywhere,
-- so nothing changes for users. Safe to run again.

ALTER VIEW IF EXISTS public.community_posts_with_authors SET (security_invoker = true);
