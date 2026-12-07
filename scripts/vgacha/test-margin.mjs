// The pull margin under load, without a chain: pools of many sizes and
// make-ups, many players pulling at once, every draw picked by weight and
// charged with the program's own arithmetic (integer weights WEIGHT_SCALE /
// value, the SDK's pullPrice on the live count and total weight, a draw past its
// player's maximum not made, the rest of what was paid in coming back). Each
// player signs the maximum the site would: the SDK's pullMarginBps from the
// pool's price ranges and weight moments (as the site's summary gives them,
// from the start of the round, so a little stale), the pulls queued ahead (the
// config's pending count) and AHEAD_DRAWS landing first.
//
// Pools are floored at MIN_VALUE ($10) with no entry minimum, except the
// launch scenario: the launch settings (min_value $1, min_entry_value $100,
// so the resting line is $50 and the margin's fallback floor is that line),
// with values from $100 up and some fallen toward the line, not under it.
//
// It checks:
//   - a pull is drawn in full whenever no more than AHEAD_DRAWS draws it did
//     not know of land between its quote and its own draws, beyond the
//     pool's pace as the site measures it (the margin's promise: all but about
//     one in a thousand), unless the margin hit its cap;
//   - the expected cost the Pull button shows is what pulls cost on average;
//   - the maximum is never under the price the player saw, and the expected
//     cost lies between that price times the count and the most paid in.
// (A draw past the maximum is never made and the rest comes back because the
// simulation charges as the program does, so neither is checked here.)
// It prints, per pool and load, how often pulls were refused or stopped
// short, how much was held over what was charged, and the estimate's error.
//
//   node scripts/vgacha/test-margin.mjs                 (quick)
//   ROUNDS=1000 SEED=7 node scripts/vgacha/test-margin.mjs  (longer)
// The VGacha SDK's pricing, the code the site and the bot price with (its build: npm ci && npm run build in packages/vgacha/sdk).
import * as sdk from "./sdk.mjs";

const ROUNDS = Number(process.env.ROUNDS ?? 120);
let seed = Number(process.env.SEED ?? 20261118) >>> 0;
/** mulberry32: reproducible runs. */
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const USD = 1_000_000n;
const PREMIUM = 800, FEE = 200, MIN_VALUE = 10n * USD;
/** Pool settings the margin reads: the pool's minimum value and the entry minimum (the resting line is half that). */
const FLOORED = { minValue: MIN_VALUE, minEntryValue: 0n };
const LAUNCH = { minValue: 1n * USD, minEntryValue: 100n * USD };

let failures = 0, checks = 0;
const ok = (cond, msg) => { checks++; if (!cond) { failures++; if (failures <= 20) console.log(`  CHECK FAILED: ${msg}`); } };

// ---------------------------------------------------------------- pools
// Values in USD for a pool of n collectibles, by make-up.
const MAKEUPS = {
  "equal": (n) => Array.from({ length: n }, () => 55),
  "two prices": (n) => Array.from({ length: n }, (_, i) => (i % 2 ? 1_000 : 50)),
  "tiers like the demo": (n) => Array.from({ length: n }, () => {
    const r = rand(), span = (lo, hi) => lo + Math.floor(rand() * (hi - lo));
    return r < 0.33 ? span(11, 85) : r < 0.66 ? span(87, 425) : r < 0.81 ? span(450, 1_980) : r < 0.9 ? span(2_280, 8_157) : span(11_323, 43_291);
  }),
  "long tail": (n) => Array.from({ length: n }, () => Math.min(1_000_000, Math.max(10, Math.round(Math.exp(Math.log(100) + 1.5 * gauss()))))),
  "one whale": (n) => Array.from({ length: n }, (_, i) => (i === 0 ? 100_000 : 50)),
  "cheap floor, rich top": (n) => Array.from({ length: n }, () => (rand() < 0.9 ? 50 + Math.floor(rand() * 10) : 500 + Math.floor(rand() * 49_500))),
  // Entered at $100 or more; a fifth since revalued down toward the resting line ($50), still in the draw.
  "launch, entry $100": (n) => Array.from({ length: n }, () => (rand() < 0.2 ? 50 + Math.floor(rand() * 50) : Math.min(1_000_000, Math.max(100, Math.round(Math.exp(Math.log(300) + 1.2 * gauss())))))),
};
/** The settings a make-up runs with (FLOORED unless listed). */
const SETTINGS = { "launch, entry $100": LAUNCH };
const SIZES = [3, 12, 50, 200, 1_000, 5_000];

/** The pool's draw: integer weights in a Fenwick tree (the program's pages, in one), its live count and total weight. */
class Pool {
  constructor(usd, settings = FLOORED) {
    this.settings = settings;
    this.value = usd.map((u) => BigInt(u) * USD);
    this.weight = this.value.map((v) => sdk.weightOf(v));
    this.n = usd.length;
    this.size = 1; while (this.size < this.n) this.size <<= 1;
    this.tree = new Float64Array(this.size + 1);
    for (let i = 0; i < this.n; i++) this.add(i, Number(this.weight[i]));
    this.live = this.n;
    this.total = this.weight.reduce((s, w) => s + w, 0n);
    this.alive = new Uint8Array(this.n).fill(1);
  }
  add(i, d) { for (let k = i + 1; k <= this.size; k += k & -k) this.tree[k] += d; }
  /** The collectible a target in [0, total weight) lands on (weights are whole numbers under 2^53, so exact). */
  find(target) {
    let pos = 0;
    for (let step = this.size; step > 0; step >>= 1) {
      if (pos + step <= this.size && this.tree[pos + step] <= target) { pos += step; target -= this.tree[pos]; }
    }
    return pos;
  }
  config(pending = 0) {
    return { activeCount: this.live, totalWeight: this.total, premiumBps: PREMIUM, protocolFeeBps: FEE, pendingCollectibles: pending, ...this.settings };
  }
  price() { return sdk.pullPrice(this.config()); }
  drawOne() {
    const i = this.find(Math.floor(rand() * Number(this.total)));
    this.alive[i] = 0;
    this.add(i, -Number(this.weight[i]));
    this.total -= this.weight[i];
    this.live--;
    return i;
  }
  /** What the site's summary gives: price ranges by tier (count and lowest value) and the weight moments. */
  summary() {
    const base = sdk.tierBase(this.price());
    const bounds = sdk.tierBounds(base);
    const floors = bounds.map(() => ({ value: null, count: 0 }));
    let m1 = 0, m2 = 0, m3 = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) continue;
      const v = this.value[i];
      let k = bounds.length - 1;
      while (k > 0 && v < bounds[k]) k--;
      floors[k].count++;
      if (floors[k].value == null || v < floors[k].value) floors[k].value = v;
      const w = 1e6 / Number(v);
      m1 += w; m2 += w * w; m3 += w * w * w;
    }
    return { floors: floors.filter((f) => f.count > 0), moments: { m1, m2, m3 } };
  }
}

// ---------------------------------------------------------------- loads
// K players, each pulling 1 to `most`; how quotes, payments landing and the
// bot's draws interleave: "burst" (everyone quotes, then pays, then the bot
// draws), "stream" (the bot draws each pull almost as soon as it lands),
// "busy" (all three at random).
const LOADS = [
  { name: "one player, 1 pull", players: 1, most: 1, mode: "stream" },
  { name: "one player, 10 pulls", players: 1, most: 10, mode: "stream", exact: 10 },
  { name: "5 players, stream", players: 5, most: 10, mode: "stream" },
  { name: "10 players, busy", players: 10, most: 10, mode: "busy" },
  { name: "20 players, burst", players: 20, most: 10, mode: "burst" },
];

// The pool's pace as the site measures it: collectibles drawn a minute lately.
// A round here is about one signing window (every player in it quotes, signs
// and lands within it), so the last round's draws are SIGNING_SECS of pace.
function runRound(usd, load, stats, lastRoundDraws, settings) {
  const pool = new Pool(usd, settings);
  // The site's summary (price ranges and weight moments), from the start of
  // the round, so a little stale by the time later players quote. The price on
  // the page follows the pool live (the live channel), so each player sees
  // the price of the moment they quote.
  const { floors, moments } = pool.summary();
  const players = Array.from({ length: load.players }, () => ({ count: load.exact ?? 1 + Math.floor(rand() * load.most) }));
  const pendingQueue = []; // landed, waiting for the bot, in order
  let pending = 0; // collectibles queued (the config's pendingCollectibles)
  let drawsDone = 0; // draws so far (to count those a pull did not know of)
  let toQuote = players.slice(), quoted = [];
  while (toQuote.length || quoted.length || pendingQueue.length) {
    const can = [];
    if (toQuote.length) can.push("quote");
    if (quoted.length) can.push("land");
    if (pendingQueue.length) can.push("draw");
    let act;
    if (load.mode === "burst") act = toQuote.length ? "quote" : quoted.length ? "land" : "draw";
    else if (load.mode === "stream") act = pendingQueue.length && rand() < 0.85 ? "draw" : can[Math.floor(rand() * can.length)];
    else act = can[Math.floor(rand() * can.length)];

    if (act === "quote") {
      const p = toQuote.shift();
      // The client builds the pull at its click: the live config, the shown price, the margin.
      const cfg = pool.config(pending);
      const free = pool.live - pending;
      p.count = Math.min(p.count, free);
      if (p.count < 1) continue;
      const unit = sdk.pullPrice(cfg);
      p.ahead = sdk.aheadDraws(lastRoundDraws * (60 / sdk.SIGNING_SECS));
      const margin = sdk.pullMarginBps(cfg, p.count, floors, moments, p.ahead);
      p.max = sdk.maxUnitPriceFor(sdk.quoteOf(unit), margin);
      p.capped = margin >= sdk.MAX_MARGIN_BPS;
      p.expected = sdk.expectedPullTotal(cfg, p.count, sdk.quoteOf(unit), moments);
      p.atQuote = sdk.quoteOf(unit) * BigInt(p.count);
      ok(p.max >= sdk.quoteOf(unit), `${load.name}: the maximum is never under the price shown`);
      ok(p.expected >= p.atQuote && p.expected <= p.max * BigInt(p.count), `${load.name}: the expected cost lies between the price times the count and the most paid in`);
      p.knownPending = pending;
      p.drawsAtQuote = drawsDone;
      quoted.push(p);
    } else if (act === "land") {
      const p = quoted.splice(Math.floor(rand() * quoted.length), 1)[0];
      // request_pull: refused past the maximum (PriceMoved) or with too few collectibles free.
      if (pool.live - pending < p.count) continue;
      if (pool.price() > p.max) {
        // Only draws made since its quote can have moved the price; those it knew were queued are in its margin.
        p.unknown = Math.max(0, drawsDone - p.drawsAtQuote - p.knownPending);
        p.outcome = "refused";
        record(p, 0n, stats);
        continue;
      }
      p.paid = p.max * BigInt(p.count);
      pending += p.count;
      pendingQueue.push(p);
    } else {
      const p = pendingQueue.shift();
      // Draws it did not know of at its quote: every pull ahead of it is drawn by now (in order),
      // so those made since its quote, beyond the pending it saw.
      p.unknown = Math.max(0, drawsDone - p.drawsAtQuote - p.knownPending);
      let charged = 0n, drawn = 0;
      for (let i = 0; i < p.count; i++) {
        const unit = pool.price();
        if (unit > p.max) break;
        pool.drawOne();
        charged += unit;
        drawn++;
      }
      let whole = charged;
      // What the whole pull would have cost with no maximum, for the estimate's error (one player: the round ends with it).
      if (load.players === 1) for (let i = drawn; i < p.count; i++) { whole += pool.price(); pool.drawOne(); }
      p.whole = whole;
      drawsDone += drawn;
      pending -= p.count;
      p.outcome = drawn === p.count ? "full" : "short";
      p.drawn = drawn;
      record(p, charged, stats);
    }
  }
  return drawsDone;
}

function record(p, charged, stats) {
  stats.requests++;
  const covered = !p.capped && p.unknown <= p.ahead;
  if (covered) { stats.covered++; if (p.outcome !== "full") stats.coveredFailed++; }
  if (p.outcome === "refused") { stats.refused++; return; }
  if (p.outcome === "short") stats.short++;
  stats.charged += charged;
  stats.held += p.paid;
  // The estimate holds where the pull can be drawn whole: under the margin's cap (past it, the button says it may draw fewer).
  if (p.unknown === 0 && p.whole != null && !p.capped) {
    stats.expected += Number(p.expected); stats.actual += Number(p.whole); stats.atQuote += Number(p.atQuote);
    stats.ratios.push(Number(p.whole) / Number(p.expected));
  }
}

// ---------------------------------------------------------------- run
console.log(`pull margin under load: ${ROUNDS} rounds per pool and load, seed ${process.env.SEED ?? 20261118}\n`);
console.log(`${"pool".padEnd(28)} ${"load".padEnd(22)} ${"pulls".padStart(6)} ${"refused".padStart(8)} ${"short".padStart(6)} ${"missed*".padStart(8)} ${"held over".padStart(9)} ${"est. err".padStart(9)} ${"vs x count".padStart(10)}`);
const totals = { covered: 0, coveredFailed: 0 };
const estErrors = [];
for (const [makeup, make] of Object.entries(MAKEUPS)) {
  for (const size of SIZES) {
    for (const load of LOADS) {
      const stats = { requests: 0, refused: 0, short: 0, covered: 0, coveredFailed: 0, charged: 0n, held: 0n, expected: 0, actual: 0, atQuote: 0, ratios: [] };
      const usd = make(size);
      let last = 0;
      for (let r = 0; r < ROUNDS; r++) last = runRound(usd, load, stats, last, SETTINGS[makeup] ?? FLOORED);
      totals.covered += stats.covered;
      totals.coveredFailed += stats.coveredFailed;
      const heldOver = stats.charged > 0n ? Number(stats.held - stats.charged) / Number(stats.charged) : 0;
      const err = stats.expected > 0 ? stats.actual / stats.expected - 1 : null;
      const naive = stats.atQuote > 0 ? stats.actual / stats.atQuote - 1 : null;
      if (err != null && load.players === 1) {
        // The sampling error of that average: three standard errors of the pulls' cost against their estimate.
        const k = stats.ratios.length, mean = stats.ratios.reduce((a, x) => a + x, 0) / k;
        const se = k > 1 ? Math.sqrt(stats.ratios.reduce((a, x) => a + (x - mean) ** 2, 0) / (k - 1) / k) : 0;
        estErrors.push({ makeup, size, load: load.name, err, noise: 3 * se, pulls: k });
      }
      const pct = (x) => `${(x * 100).toFixed(2)}%`;
      console.log(`${`${makeup}, ${size}`.padEnd(28)} ${load.name.padEnd(22)} ${String(stats.requests).padStart(6)} ${pct(stats.refused / Math.max(1, stats.requests)).padStart(8)} ${pct(stats.short / Math.max(1, stats.requests)).padStart(6)} ${(stats.covered ? pct(stats.coveredFailed / stats.covered) : "-").padStart(8)} ${pct(heldOver).padStart(9)} ${(err == null ? "-" : pct(err)).padStart(9)} ${(naive == null ? "-" : pct(naive)).padStart(10)}`);
    }
  }
}
console.log("\n* missed: pulls not drawn in full among those the margin covers (no more draws it did not know of than the pace allows for, margin under its cap)");
console.log("  held over: paid in beyond what was charged (it comes back); est. err: what the whole pull costs (no maximum) against the button's expected cost (one player);");
console.log("  vs x count: actual cost against the price times the count (what the button showed before)\n");

// The margin's promise, over every pull it covers.
const MISS_BUDGET = 0.001;
const missRate = totals.coveredFailed / Math.max(1, totals.covered);
ok(totals.covered > 0, "the margin covers some pulls, so its promise is tested");
ok(missRate <= MISS_BUDGET, `pulls the margin covers are drawn in full all but one in a thousand times (missed ${(missRate * 100).toFixed(3)}% of ${totals.covered})`);
// The expected cost: within 2% of what pulls actually cost on average (beyond the sampling's own error).
// (Where at least 30 pulls were under the cap, since fewer make no average.)
const averaged = estErrors.filter((x) => x.pulls >= 30);
ok(averaged.length > 0, "some pool and load has enough pulls to average, so the expected cost is tested");
for (const e of averaged) {
  ok(Math.abs(e.err) <= 0.02 + e.noise, `expected cost within 2% (${e.makeup}, ${e.size}, ${e.load}: ${(e.err * 100).toFixed(2)}%, sampling error ${(e.noise * 100).toFixed(2)}% over ${e.pulls} pulls)`);
}
console.log(failures ? `MARGIN FAILED: ${failures} of ${checks} checks` : `MARGIN GOOD: ${checks} checks passed (missed ${(missRate * 100).toFixed(3)}% of ${totals.covered} covered pulls)`);
process.exit(failures ? 1 : 0);
