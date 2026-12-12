-- Retire the unused sportsbook result-review flag from the member read model.
ALTER TABLE public.member_betting_history
  DROP COLUMN IF EXISTS review_required;
