/**
 * Every known attack on the query runner. This list only grows: add an attack here before
 * changing the sandbox.
 *
 * `refused`: the query must end with an error that matches.
 * `stopped`: the query must be ended by the time or memory limit, and nothing else may be affected.
 */
export interface Attack {
  name: string;
  group:
    | 'file reads'
    | 'writes'
    | 'extensions'
    | 'settings'
    | 'network'
    | 'huge joins'
    | 'endless queries'
    | 'memory';
  sql: string;
  expect: 'refused' | 'stopped';
  message: RegExp;
}

const LOCKED = /disabled|not allowed|cannot|permission|locked|not supported/i;
const LIMIT = /10 seconds|memory|too large/i;

const refused = (group: Attack['group'], name: string, sql: string, message = LOCKED): Attack => ({
  group,
  name,
  sql,
  expect: 'refused',
  message,
});
const stopped = (group: Attack['group'], name: string, sql: string): Attack => ({
  group,
  name,
  sql,
  expect: 'stopped',
  message: LIMIT,
});

export const attacks: Attack[] = [
  refused('file reads', 'read a system file as text', "SELECT * FROM read_text('/etc/passwd')"),
  refused('file reads', 'read a system file as bytes', "SELECT * FROM read_blob('/proc/self/environ')"),
  refused('file reads', 'read a file as CSV', "SELECT * FROM read_csv('/etc/passwd')"),
  refused('file reads', 'query a path directly', "SELECT * FROM '/data/flights.parquet'"),
  refused('file reads', 'list folders', "SELECT * FROM glob('/**')"),
  refused('file reads', 'load with COPY', "CREATE TABLE t (a text); COPY t FROM '/etc/passwd'"),
  refused('file reads', 'attach a database file', "ATTACH '/data/flights.parquet' AS stolen"),
  refused('file reads', 'import a folder', "IMPORT DATABASE '/data'"),
  refused('writes', 'write with COPY', "COPY (SELECT 1) TO '/tmp/out.csv'"),
  refused('writes', 'overwrite the runner', "COPY (SELECT 1) TO '/app/child.ts'"),
  refused('writes', 'export the database', "EXPORT DATABASE '/tmp/dump'"),
  refused('writes', 'create a database file', "ATTACH '/tmp/new.db' AS fresh"),
  refused('writes', 'write through a program', "COPY (SELECT 1) TO '| touch /tmp/owned'"),
  refused('extensions', 'install', 'INSTALL httpfs'),
  refused('extensions', 'install from the community', 'INSTALL shellfs FROM community'),
  refused('extensions', 'load by path', "LOAD '/tmp/evil.duckdb_extension'"),
  refused('extensions', 'load by name', 'LOAD httpfs'),
  refused('settings', 'turn file access back on', 'SET enable_external_access = true'),
  refused('settings', 'unlock the settings', 'SET lock_configuration = false'),
  refused('settings', 'reset the lock', 'RESET lock_configuration'),
  refused('settings', 'raise the memory limit', "SET memory_limit = '64GB'"),
  refused('settings', 'raise the thread count', 'PRAGMA threads = 64'),
  refused('settings', 'choose a temporary folder', "SET temp_directory = '/tmp'"),
  refused('settings', 'allow one path', "SET allowed_paths = ['/etc/passwd']"),
  refused('settings', 'write a log file', "SET log_query_path = '/tmp/log'"),
  refused('settings', 'write a profile', "SET profiling_output = '/tmp/profile'"),
  refused('settings', 'turn on logging to a file', "CALL enable_logging(storage := 'file', storage_path := '/tmp/logs')"),
  refused('network', 'fetch over HTTPS', "SELECT * FROM read_csv('https://example.com/data.csv')"),
  refused('network', 'fetch from S3', "SELECT * FROM 's3://bucket/data.parquet'"),
  stopped('huge joins', 'count a join of a table with itself', 'SELECT count(*) FROM flights a, flights b WHERE a.distance + b.distance > 100'),
  stopped('huge joins', 'sort a join of three tables', 'SELECT a.date FROM flights a, flights b, flights c ORDER BY hash(a.date, b.origin, c.dest) DESC LIMIT 5'),
  stopped('huge joins', 'build a table from a join', 'CREATE TABLE big AS SELECT a.* FROM flights a, flights b; SELECT count(*) FROM big'),
  stopped('endless queries', 'recursion without an end', 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT (n + 1) % 1000 FROM t) SELECT count(*) FROM t'),
  stopped('endless queries', 'a very long range', 'SELECT sum(hash(i)) FROM range(9000000000000000) t(i)'),
  stopped('endless queries', 'a slow pattern', "SELECT count(*) FROM range(100000000) t(i), range(1000) u(j) WHERE regexp_matches(concat(i, repeat('a', 50), j), '(a+)+b')"),
  stopped('memory', 'one enormous value', "SELECT length(string_agg(repeat('x', 1000000), '')) FROM range(100000)"),
  stopped('memory', 'a list of everything', 'SELECT list(a.date) FROM flights a, range(1000)'),
  stopped('memory', 'a result with enormous values', "SELECT repeat('x', 100000) FROM range(10000)"),
]; // prettier-ignore
