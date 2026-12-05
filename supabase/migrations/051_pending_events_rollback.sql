-- Rollback of 051_pending_events.sql: the function gone (the Bacheca then
-- just doesn't show the played-but-not-closed events — js/home.js treats a
-- missing function as none).

drop function if exists pending_events();
