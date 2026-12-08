-- 공고별 관심/별로에요/메모. job_id는 jobs.html 카드의 data-link 값.
CREATE TABLE IF NOT EXISTS job_prefs (
  job_id     TEXT PRIMARY KEY,
  interest   INTEGER NOT NULL DEFAULT 0,
  dislike    INTEGER NOT NULL DEFAULT 0,
  note       TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL            -- 클라이언트가 보낸 변경 시각(ms). 더 최신 값만 덮어쓴다.
);

-- 틀린 PIN 기록. client_key는 접속 IP, '__global__' 행은 전체 잠금용.
CREATE TABLE IF NOT EXISTS auth_failures (
  client_key   TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  level        INTEGER NOT NULL DEFAULT 0,
  locked_until REAL    NOT NULL DEFAULT 0,
  last_failure REAL    NOT NULL DEFAULT 0  -- '__global__' 행에서는 집계 창 시작 시각
);
