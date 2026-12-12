-- Guest channels are authorized by the calling VM, and the guest holds no
-- broker token. No build in the previous release reads or writes this table.
DROP TABLE IF EXISTS session_broker_tokens;
