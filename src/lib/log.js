// one json object per line on stdout, so a log viewer (railway, docker compose
// logs) can read and filter the fields. no library needed
export function log(level, fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, ...fields }));
}
