
- Access rules live on the server in `supabase/functions/_shared/access.ts` and are applied by every edge function that reads or writes tenant data; `src/lib/permissions.ts` only controls what is shown. Why: browser-only checks can be bypassed.
