// MLFL Top 3 robot. GitHub runs this every hour (see .github/workflows/top3.yml).
// 1. When every game of a week is final, it saves that week's player rankings (week.t3top) into data.json,
//    so Top 3 points are scored from one fixed list everyone sees.
// 2. Once a day (and after each finished week) it rebuilds players.json: every player on an NFL roster with
//    their season stats and average rating per game, for the Top 3 pick list.
// Ratings come from the site's own code (boxStats in index.html), so they always match what the site shows.
import fs from 'node:fs';

const FILE = 'data.json', PFILE = 'players.json';
const HDR = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Accept': 'application/json', 'Referer': 'https://www.espn.com/nfl/scoreboard', 'Origin': 'https://www.espn.com' };
const API = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/';
const key = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url, { headers: HDR }); if (r.ok) return await r.json(); console.log(`ESPN answered ${r.status} for ${url}`); }
    catch (e) { console.log(`Could not reach ESPN for ${url}: ${e.message}`); }
    await sleep(1500 * (i + 1));
  }
  return null;
}
// The site's rating code, taken straight from index.html.
const html = fs.readFileSync('index.html', 'utf8');
const a = html.indexOf('// Every made field goal'), b = html.indexOf('function boxView(');
if (a < 0 || b < 0) { console.log('Could not find the rating code in index.html.'); process.exit(1); }
const { boxStats, fgPlays } = new Function(html.slice(a, b) + ';return {boxStats,fgPlays};')();

const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const etDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)).replace(/-/g, '');
const done = (g) => g.nc || (g.fin && g.sa != null && g.sh != null);
// Weeks before Top 3 started don't need rankings (and some have games without a kickoff time).
const T3FROM = (Number((data.cfg && data.cfg.season) || 0) > 2026) ? 1 : 13;

// Every player's whole-game rating in one game (both teams), like the site's Top 10.
function gameRatings(j) {
  const out = [];
  for (const bx of (j.boxscore && j.boxscore.players) || []) {
    const tid = String((bx.team && bx.team.id) || ''), team = (bx.team && (bx.team.name || bx.team.shortDisplayName)) || '';
    const B = boxStats(bx, {}, fgPlays(j, tid)), seen = {};
    for (const l of [B.off, B.def, B.spc]) for (const x of l) {
      if (seen[x.p.id]) continue; seen[x.p.id] = 1;
      out.push({ id: String(x.p.id), n: x.p.full || x.p.name, t: team, tid, r: x.r, p: x.p });
    }
  }
  return out;
}
const rankList = (rows) => { rows.sort((x, y) => y.r - x.r); rows.forEach((x) => { x.k = 1 + rows.filter((y) => y.r > x.r).length; }); return rows; };

let changed = false;
// ---- 1. Final rankings for finished weeks ----
for (const [n, w] of Object.entries(data.weeks || {})) {
  const games = Object.values(w.games || {});
  if (w.t3top || !games.length || !games.every(done) || Number(n) < T3FROM) continue;
  const live = games.filter((g) => !g.nc);
  const ids = {};
  for (const d of [...new Set(live.filter((g) => g.kick && !isNaN(Date.parse(g.kick))).map((g) => etDay(g.kick)))]) {
    const sb = await get(API + 'scoreboard?dates=' + d);
    for (const ev of (sb && sb.events) || []) {
      const cs = ((ev.competitions || [])[0] || {}).competitors || [];
      const nm = (c) => key((c.team && (c.team.name || c.team.shortDisplayName)) || '');
      const A = cs.find((c) => c.homeAway === 'away'), H = cs.find((c) => c.homeAway === 'home');
      if (A && H) ids[nm(A) + '|' + nm(H)] = String(ev.id);
    }
  }
  let rows = [], missing = 0;
  for (const g of live) {
    const eid = ids[key(g.away) + '|' + key(g.home)] || ids[key(g.home) + '|' + key(g.away)];
    if (!eid) { missing++; continue; }
    const j = await get(API + 'summary?event=' + eid);
    if (!j) { missing++; continue; }
    rows = rows.concat(gameRatings(j).map(({ id, n: nm, t, r }) => ({ id, n: nm, t, r })));
  }
  if (missing) { console.log(`Week ${n}: ${missing} game(s) not loaded yet; trying again next run.`); continue; }
  rankList(rows);
  w.t3top = { at: new Date().toISOString(), list: rows.filter((x) => x.k <= 60).map(({ id, n: nm, t, r, k }) => ({ id, n: nm, t, r, k })) };
  // Keep the finish of every player someone picked, even outside the top 60.
  const picked = new Set();
  for (const e of Object.values(data.entries || {})) { const t3 = e.weeks && e.weeks[n] && e.weeks[n].t3; if (t3 && t3.ids) t3.ids.forEach((i) => picked.add(String(i))); }
  for (const x of rows) if (x.k > 60 && picked.has(x.id)) w.t3top.list.push({ id: x.id, n: x.n, t: x.t, r: x.r, k: x.k });
  console.log(`Week ${n}: saved final Top 3 rankings (${rows.length} players, #1 ${rows[0] && rows[0].n} ${rows[0] && rows[0].r}).`);
  changed = true;
}
if (changed) fs.writeFileSync(FILE, JSON.stringify(data, null, 1));

// ---- 2. Season list: players.json ----
let old = null; try { old = JSON.parse(fs.readFileSync(PFILE, 'utf8')); } catch (e) {}
const today = new Date().toISOString().slice(0, 10);
if (!changed && old && old.day === today && !process.env.FORCE) { console.log('players.json is up to date.'); process.exit(0); }
const season = Number((data.cfg && data.cfg.season) || new Date().getUTCFullYear());
const events = [];
for (const [st, max] of [[2, 18], [3, 5]]) {
  for (let wk = 1; wk <= max; wk++) {
    const sb = await get(`${API}scoreboard?dates=${season}&seasontype=${st}&week=${wk}`);
    const evs = ((sb && sb.events) || []).filter((ev) => { const t = (((ev.competitions || [])[0] || {}).status || {}).type || {}; return t.completed || t.state === 'post'; });
    evs.forEach((ev) => events.push(String(ev.id)));
    if (sb && !evs.length && st === 2 && wk > 1) break;
  }
}
console.log(`Season so far: ${events.length} finished games.`);
// Rosters: each player's current team and position (and who is still on a roster).
const teams = await get(API + 'teams');
const roster = {};
for (const t of ((((teams || {}).sports || [])[0] || {}).leagues || [])[0]?.teams || []) {
  const tm = t.team || {}, r = await get(API + 'teams/' + tm.id + '/roster');
  for (const grp of (r && r.athletes) || []) for (const x of grp.items || [grp]) if (x && x.id) roster[String(x.id)] = { t: tm.name, pos: (x.position && x.position.abbreviation) || '' };
}
console.log(`Rosters: ${Object.keys(roster).length} players.`);
const P = {}, NUM = ['cmp','att','py','ptd','int','car','ry','rtd','rec','tgt','wy','wtd','fl','tkl','solo','sk','tfl','pd','td','itd','fgm','fga','xpm','xpa','pn','kr','kry','krt','pr','pry','prt'];
for (const id of events) {
  const j = await get(API + 'summary?event=' + id); if (!j) continue;
  for (const x of gameRatings(j)) {
    const a = P[x.id] = P[x.id] || { id: x.id, n: x.n, g: 0, sum: 0, o: {}, d: {}, s: {} };
    a.g++; a.sum += x.r;
    for (const [k, src] of [['o', x.p.o], ['d', x.p.d], ['s', x.p.s]]) for (const f of NUM) if (src[f]) a[k][f] = (a[k][f] || 0) + src[f];
  }
}
const c = (n) => Number(n || 0).toLocaleString('en-US');
function line(a) {
  const o = a.o, d = a.d, s = a.s, x = [];
  if (o.att >= 20) x.push(c(o.py) + ' pass yds', (o.ptd || 0) + ' TD', (o.int || 0) + ' INT');
  if (o.car >= 10) x.push(c(o.ry) + ' rush yds');
  if (o.rec) x.push((o.rec || 0) + ' rec', c(o.wy) + ' rec yds');
  const td = (o.rtd || 0) + (o.wtd || 0); if (td && !(o.att >= 20)) x.push(td + ' TD');
  if (!x.length && (d.tkl || d.sk || d.int)) { if (d.tkl) x.push(d.tkl + ' tackles'); if (d.sk) x.push(d.sk + ' sacks'); if (d.int) x.push(d.int + ' INT'); }
  if (!x.length && s.fga) x.push(s.fgm + '/' + s.fga + ' FG');
  if (!x.length && (s.kr || s.pr)) x.push(c((s.kry || 0) + (s.pry || 0)) + ' return yds');
  if (!x.length && o.car) x.push(c(o.ry) + ' rush yds');
  return x.join(' · ');
}
const list = Object.values(P).filter((a) => roster[a.id] && a.sum > 0).map((a) => ({ id: a.id, n: a.n, t: roster[a.id].t, pos: roster[a.id].pos, g: a.g, avg: Math.round((a.sum / a.g) * 10) / 10, line: line(a) }))
  .sort((x, y) => y.avg - x.avg || y.g - x.g);
fs.writeFileSync(PFILE, JSON.stringify({ day: today, at: new Date().toISOString(), season, games: events.length, players: list }));
console.log(`players.json: ${list.length} players.`);
