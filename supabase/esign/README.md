# esign backend (source copy)

The Supabase side of `/sign`. Deployed to **pulse-staging** on Nov 30, 2026; not yet on the pilot project.
Move these into the app repo (`Pulse-Cosmetic-Solutions/pulse`, `supabase/`) with the other migrations and functions.

- `migration.sql`: tables in `private`, `service_esign_*` functions for the Edge Function, `esign_admin.*` for the founder's admin page.
- `index.ts`, `pdf.ts`: the `esign` Edge Function (`verify_jwt = false`; uses `../_shared/edge.ts`). Optional secrets: `RESEND_API_KEY`, `EMAIL_FROM` to email the completed PDF to signers.
