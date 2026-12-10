-- 0017: nobody may TRUNCATE the audit log (step 16, SECURITY.md R10).
--
-- 0016 revoked TRUNCATE from the app role but left it with the owner, unlike
-- every other company table (0005 to 0014). TRUNCATE ignores row-level
-- security, so one command would wipe every company's history at once.
-- Retention stays possible as the owner, one company and date range at a
-- time, with DELETE.
revoke truncate on public.audit_log from public, stockroom_app, current_user;
