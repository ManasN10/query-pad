/**
 * Builds the two bundled tables from public-domain US government data.
 *   flights: Bureau of Transportation Statistics, on-time performance, July 2025
 *   weather: NOAA GHCN-Daily, the station at each of 30 large airports, July 2025
 * Raw files go to data/raw, which stays out of git.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { DuckDBInstance } from '@duckdb/node-api';

const RAW = 'data/raw';
const NAME = 'On_Time_Reporting_Carrier_On_Time_Performance_1987_present_2025_7.zip';
const STATIONS: Record<string, string> = {
  ATL: '13874', AUS: '13904', BNA: '13897', BOS: '14739', BWI: '93721', CLT: '13881', DCA: '13743',
  DEN: '03017', DFW: '03927', DTW: '94847', EWR: '14734', HNL: '22521', IAD: '93738', IAH: '12960',
  JFK: '94789', LAS: '23169', LAX: '23174', LGA: '14732', MCO: '12815', MDW: '14819', MIA: '12839',
  MSP: '14922', ORD: '94846', PHL: '13739', PHX: '23183', SAN: '23188', SEA: '24233', SFO: '23234',
  SLC: '24127', TPA: '12842',
}; // prettier-ignore

async function download(url: string, file: string) {
  if (existsSync(file)) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
}

mkdirSync(RAW, { recursive: true });
await download(`https://transtats.bts.gov/PREZIP/${NAME}`, `${RAW}/${NAME}`);
execFileSync('unzip', ['-oq', `${RAW}/${NAME}`, '*.csv', '-d', RAW]);
for (const [airport, id] of Object.entries(STATIONS)) {
  await download(
    `https://noaa-ghcn-pds.s3.amazonaws.com/csv/by_station/USW000${id}.csv`,
    `${RAW}/${airport}.csv`,
  );
}

const db = await (await DuckDBInstance.create()).connect();
await db.run(`COPY (
  SELECT FlightDate AS date, Reporting_Airline AS carrier, Flight_Number_Reporting_Airline::INTEGER AS flight_number,
         Origin AS origin, Dest AS dest, CRSDepTime AS scheduled_departure,
         DepDelay::SMALLINT AS departure_delay, ArrDelay::SMALLINT AS arrival_delay,
         Cancelled::INTEGER::BOOLEAN AS cancelled, Distance::SMALLINT AS distance
  FROM read_csv('${RAW}/On_Time*.csv', ignore_errors = false, null_padding = true)
  ORDER BY origin, date, carrier, scheduled_departure
) TO 'data/flights.parquet' (FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 19)`);
await db.run(`COPY (
  SELECT regexp_extract(filename, '([A-Z]{3})\\.csv', 1) AS airport,
         strptime(DATE::VARCHAR, '%Y%m%d')::DATE AS date,
         max(DATA_VALUE) FILTER (ELEMENT = 'TMAX') / 10 AS high_c,
         max(DATA_VALUE) FILTER (ELEMENT = 'TMIN') / 10 AS low_c,
         max(DATA_VALUE) FILTER (ELEMENT = 'PRCP') / 10 AS rain_mm,
         max(DATA_VALUE) FILTER (ELEMENT = 'AWND') / 10 AS wind_ms
  FROM read_csv('${RAW}/[A-Z][A-Z][A-Z].csv', filename = true, all_varchar = false)
  WHERE DATE BETWEEN 20250701 AND 20250731 AND Q_FLAG IS NULL
  GROUP BY ALL ORDER BY airport, date
) TO 'data/weather.parquet' (FORMAT parquet, COMPRESSION zstd)`);

for (const table of ['flights', 'weather']) {
  const file = `data/${table}.parquet`;
  const rows = (await db.runAndReadAll(`SELECT count(*)::INTEGER FROM '${file}'`)).getRows()[0]![0];
  const bytes = statSync(file).size;
  if (bytes > 10_000_000) throw new Error(`${file} is over 10 MB`);
  console.log(`${file}: ${String(rows)} rows, ${(bytes / 1e6).toFixed(2)} MB`);
}
