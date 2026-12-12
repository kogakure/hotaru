-- SI-667: active sources are checked at least once a day. Pull in those already scheduled further out.
UPDATE `sources` SET `next_fetch_at` = unixepoch('subsec') * 1000 + 86400000 WHERE `status` = 'ok' AND `next_fetch_at` > unixepoch('subsec') * 1000 + 86400000;
