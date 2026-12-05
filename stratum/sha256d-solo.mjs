#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════════
   sha256d-solo.mjs — solo SHA-256d stratum server for Bitcoin Cash Node

   Derived from the scrypt solo stratum in dogeltc-dashboard-startos. What is
   shared is the part that is not about the hash: vardiff, metering, jobs keyed
   by payout target, the stats API. What differs, and why:

     - Proof of work is SHA-256d, and difficulty 1 is Bitcoin's 0xffff << 208:
       2^32 hashes per difficulty-1 share, NOT scrypt's 2^16. See DIFF1.
     - No segwit, no witness commitment, no MWEB, no merge mining. Bitcoin Cash
       has none of them. The coinbase is one plain transaction.
     - Payout addresses are CashAddr (bitcoincash:q…/p…), which has its own
       40-bit checksum and is not bech32, plus legacy base58.
     - Version rolling (BIP310 mining.configure). SHA-256 ASICs expect it and
       put rolled bits in a sixth mining.submit parameter; ignoring it makes
       every share from such a miner hash to the wrong header.
     - Transactions are taken from getblocktemplate in the order given: Bitcoin
       Cash requires canonical (txid) ordering and the node already applies it.

   Solo only. No shares database, no payout accounting, no balances, no fee:
   whoever finds the block is paid directly by its coinbase.

     --meter      Pure checks: meter, vardiff, difficulty-1, addresses.
     --selftest   --meter, then a synthetic miner mines real regtest blocks
                  through the full stratum loop, with and without version
                  rolling, and the node must accept them.
     (default)    Runs the server.
   ═══════════════════════════════════════════════════════════════════════════ */

import net from 'node:net';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

/* ── primitives ───────────────────────────────────────────────────────────── */

const sha256 = (b) => createHash('sha256').update(b).digest();
const sha256d = (b) => sha256(sha256(b));
const rev = (b) => Buffer.from(b).reverse();
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}

function scriptNum(n) {
  if (n === 0) return Buffer.alloc(0);
  let v = Math.abs(n); const out = [];
  while (v) { out.push(v & 0xff); v = Math.floor(v / 256); }
  if (out[out.length - 1] & 0x80) out.push(0x00);
  return Buffer.from(out);
}

const pushData = (b) => b.length < 0x4c
  ? Buffer.concat([Buffer.from([b.length]), b])
  : Buffer.concat([Buffer.from([0x4c, b.length]), b]);

/* ── addresses ─────────────────────────────────────────────────────────────
 *
 * Getting a payout script wrong LOSES THE BLOCK silently: a script hash
 * wrapped in a pay-to-pubkey-hash output is valid, accepted, and spendable by
 * nobody. So every branch below maps an address TYPE, read from the address's
 * own version field, to a script, and anything unrecognised is refused rather
 * than guessed. Checked against bitcoind's own validateaddress in --selftest. */

const p2pkh = (h) => Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), h, Buffer.from([0x88, 0xac])]);
const p2sh = (h) => Buffer.concat([Buffer.from([0xa9, 0x14]), h, Buffer.from([0x87])]);
/* P2SH32 (May 2023 upgrade): OP_HASH256 <32 bytes> OP_EQUAL. */
const p2sh32 = (h) => Buffer.concat([Buffer.from([0xaa, 0x20]), h, Buffer.from([0x87])]);

const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
/* Which prefixes this server pays. The network is decided by the PREFIX, and a
   prefix-less address is taken as belonging to the network the node runs. */
const CASHADDR_PREFIXES = new Set(['bitcoincash', 'bchtest', 'bchreg']);

/* The CashAddr checksum: a BCH code over GF(2^5) with a 40-bit result. It is
   NOT bech32's 30-bit polymod, and the separator handling differs (the prefix
   contributes only its low 5 bits per character, then a single zero). */
function cashPolymod(values) {
  const GEN = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
  let c = 1n;
  for (const d of values) {
    const c0 = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
    for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= GEN[i];
  }
  return c ^ 1n;
}

function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) throw new Error('bad cashaddr value');
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error('bad cashaddr padding');
  return out;
}

/** Returns { script, prefix } for a CashAddr, or null when `addr` is not one. */
function cashAddrDecode(addr, defaultPrefix) {
  if (addr.toLowerCase() !== addr && addr.toUpperCase() !== addr) return null;
  const lower = addr.toLowerCase();
  const colon = lower.indexOf(':');
  const prefix = colon === -1 ? defaultPrefix : lower.slice(0, colon);
  const body = colon === -1 ? lower : lower.slice(colon + 1);
  if (colon !== -1 && !CASHADDR_PREFIXES.has(prefix)) {
    throw new Error(`unknown address prefix "${prefix}"`);
  }
  if (body.length < 42 || ![...body].every((ch) => CASHADDR_CHARSET.includes(ch))) {
    if (colon !== -1) throw new Error(`invalid CashAddr ${addr}`);
    return null;                         // not CashAddr; let base58 try it
  }
  const data = [...body].map((ch) => CASHADDR_CHARSET.indexOf(ch));
  const pre = [...prefix].map((ch) => ch.charCodeAt(0) & 0x1f);
  if (cashPolymod([...pre, 0, ...data]) !== 0n) {
    if (colon === -1) return null;       // could still be base58 by chance
    throw new Error(`bad CashAddr checksum: ${addr}`);
  }
  const payload = Buffer.from(convertBits(data.slice(0, -8), 5, 8, false));
  const version = payload[0], hash = payload.subarray(1);
  if (version & 0x80) throw new Error('reserved CashAddr version bit set');
  const type = (version >> 3) & 0x0f;
  const sizeBits = [160, 192, 224, 256, 320, 384, 448, 512][version & 7];
  if (hash.length * 8 !== sizeBits) throw new Error(`CashAddr hash length mismatch in ${addr}`);
  /* Types 2 and 3 are the CashTokens "token-aware" forms of 0 and 1: the
     output script is identical, the type only signals the wallet accepts
     tokens. */
  if ((type === 0 || type === 2) && hash.length === 20) return { script: p2pkh(hash), prefix };
  if ((type === 1 || type === 3) && hash.length === 20) return { script: p2sh(hash), prefix };
  if ((type === 1 || type === 3) && hash.length === 32) return { script: p2sh32(hash), prefix };
  throw new Error(`unsupported CashAddr type ${type} / ${sizeBits} bits: ${addr}`);
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(addr) {
  let num = 0n;
  for (const ch of addr) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error(`not a Bitcoin Cash address: ${addr}`);
    num = num * 58n + BigInt(i);
  }
  let hex = num.toString(16); if (hex.length % 2) hex = '0' + hex;
  let leading = 0; for (const ch of addr) { if (ch === '1') leading++; else break; }
  const d = Buffer.concat([Buffer.alloc(leading), Buffer.from(hex, 'hex')]);
  if (d.length !== 25) throw new Error(`bad address length for ${addr}`);
  const body = d.subarray(0, 21);
  if (!sha256d(body).subarray(0, 4).equals(d.subarray(21))) throw new Error(`bad checksum: ${addr}`);
  /* Legacy version bytes, Bitcoin Cash's (the same as Bitcoin's):
   *     0  mainnet P2PKH  1…        111  testnet/regtest P2PKH  m…/n…
   *     5  mainnet P2SH   3…        196  testnet/regtest P2SH   2…
   * Anything else is another chain's address and is refused. */
  const v = body[0], h = body.subarray(1);
  if (v === 0 || v === 111) return { script: p2pkh(h), net: v === 0 ? 'main' : 'test' };
  if (v === 5 || v === 196) return { script: p2sh(h), net: v === 5 ? 'main' : 'test' };
  throw new Error(`address version ${v} is not Bitcoin Cash: ${addr}`);
}

/* Which network the node is on, set once from getblockchaininfo so an address
   for the wrong network is refused instead of paid. */
let NETWORK = process.env.COIN_NETWORK || 'main';
const PREFIX_FOR = { main: 'bitcoincash', test: 'bchtest', test4: 'bchtest', chip: 'bchtest',
  scale: 'bchtest', regtest: 'bchreg' };

function addressToScript(addr) {
  const want = PREFIX_FOR[NETWORK] || 'bitcoincash';
  const cash = cashAddrDecode(String(addr).trim(), want);
  if (cash) {
    if (cash.prefix !== want) throw new Error(`${addr} is a ${cash.prefix} address; this node is ${want}`);
    return cash.script;
  }
  const legacy = base58Decode(String(addr).trim());
  const wantNet = NETWORK === 'main' ? 'main' : 'test';
  if (legacy.net !== wantNet) throw new Error(`${addr} is for the wrong network`);
  return legacy.script;
}

/* ── coinbase and merkle ──────────────────────────────────────────────────── */

/* Bitcoin Cash rejects transactions under 65 bytes (May 2023; 100 before
   that). A short coinbase is padded inside its scriptSig so it can never
   trip that rule. */
const MIN_TX_SIZE = 100;

function splitCoinbase({ height, value, script, en1Size, en2Size, tag }) {
  const build = (tail) => {
    const payload = Buffer.concat([Buffer.alloc(en1Size + en2Size), tail]);
    const scriptSig = Buffer.concat([pushData(scriptNum(height)), pushData(payload)]);
    if (scriptSig.length > 100) throw new Error(`coinbase scriptSig ${scriptSig.length} > 100`);
    const full = Buffer.concat([
      u32le(1), varint(1), Buffer.alloc(32), Buffer.from('ffffffff', 'hex'),
      varint(scriptSig.length), scriptSig, Buffer.from('ffffffff', 'hex'),
      varint(1), u64le(value), varint(script.length), script,
      u32le(0),
    ]);
    const at = 4 + 1 + 32 + 4 + varint(scriptSig.length).length
      + pushData(scriptNum(height)).length + (payload.length < 0x4c ? 1 : 2);
    return { full, at };
  };
  let tail = Buffer.from(tag);
  let { full, at } = build(tail);
  if (full.length < MIN_TX_SIZE) {
    tail = Buffer.concat([tail, Buffer.alloc(MIN_TX_SIZE - full.length, 0x20)]);
    ({ full, at } = build(tail));
  }
  return { coinb1: full.subarray(0, at), coinb2: full.subarray(at + en1Size + en2Size), size: full.length };
}

function merkleBranch(otherTxids) {
  const branch = []; let layer = otherTxids.map(Buffer.from);
  while (layer.length > 0) {
    branch.push(layer[0]);
    const next = [];
    for (let i = 1; i < layer.length; i += 2)
      next.push(sha256d(Buffer.concat([layer[i], i + 1 < layer.length ? layer[i + 1] : layer[i]])));
    layer = next;
  }
  return branch;
}

const foldBranch = (cbTxid, branch) =>
  branch.reduce((root, sib) => sha256d(Buffer.concat([root, sib])), Buffer.from(cbTxid));

function targetFromBits(bitsHex) {
  const bits = parseInt(bitsHex, 16);
  const exp = bits >>> 24, mant = BigInt(bits & 0x007fffff);
  return exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
}

const hashToBig = (h) => BigInt('0x' + rev(h).toString('hex'));

/* ── difficulty ───────────────────────────────────────────────────────────
 *
 * SHA-256d difficulty 1 is the target 0x00000000ffff0000…0000 = 0xffff << 208,
 * the "pdiff" convention every SHA-256 pool and miner uses. From first
 * principles: a uniformly random 256-bit hash is at or below T with
 * probability (T+1)/2^256, so the expected number of hashes per share is
 * 2^256 / (0xffff · 2^208) = 2^48 / 65535 = 2^32 · (65536/65535)
 * = 4,295,032,833, which every pool rounds to 2^32 = 4,294,967,296 (0.0015%).
 *
 * This is the constant the scrypt server shifts by 16 bits; using scrypt's
 * 2^16 here would make every hashrate figure 65536x too LOW and hand an ASIC
 * difficulties it clears thousands of times a second. --meter pins both. */
const DIFF1 = 0xffffn << 208n;
const HASHES_PER_DIFF1 = 2 ** 32;
const targetForDifficulty = (d) => {
  /* Fractional difficulty allowed (a slow CPU miner can want < 1): scale. */
  const scaled = BigInt(Math.max(1, Math.round(d * 1e6)));
  return (DIFF1 * 1000000n) / scaled;
};
const diffOfTarget = (target) =>
  target > 0n ? Number((DIFF1 * 1000000n) / target) / 1000000 : null;

/**
 * mining.notify sends prevhash with each 4-byte word reversed. A test miner
 * written alongside this shares any misunderstanding it contains, so the
 * regtest selftest cannot settle it — only real firmware can. If an ASIC
 * rejects every share, this is the first thing to look at.
 */
function prevhashToStratum(displayHex) {
  const internal = rev(Buffer.from(displayHex, 'hex'));
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) rev(internal.subarray(i * 4, i * 4 + 4)).copy(out, i * 4);
  return out.toString('hex');
}

/* ── version rolling (BIP310) ─────────────────────────────────────────────
 *
 * The miner asks with mining.configure(["version-rolling"], {"version-rolling.
 * mask": "1fffe000", ...}); we answer with the intersection of its mask and
 * ours. It then submits a sixth parameter, the rolled bits, and the header
 * version is (job.version & ~mask) | (bits & mask). Bits outside the
 * negotiated mask are a protocol error and the share is refused. 0x1fffe000
 * is the BIP320 general-purpose range: it leaves the top three bits and the
 * low 13 (BIP9 signalling) alone. */
const VERSION_MASK = parseInt(process.env.VERSION_ROLLING_MASK || '1fffe000', 16) >>> 0;

/* ── RPC ──────────────────────────────────────────────────────────────────── */

/* Cookie auth, read fresh on every call and never cached: the node rewrites
   .cookie on every start, and a node restart is exactly when a miner most
   needs the stratum to keep working. */
function cookieAuth(path) {
  const raw = readFileSync(path, 'utf8').trim();
  return 'Basic ' + Buffer.from(raw).toString('base64');
}

const cfg = {
  host: process.env.RPC_HOST || '127.0.0.1',
  port: process.env.RPC_PORT || '18443',
  user: process.env.RPC_USER || '',
  pass: process.env.RPC_PASS || '',
  cookie: process.env.RPC_COOKIE || '',
};

async function rpc(method, params = []) {
  const res = await fetch(`http://${cfg.host}:${cfg.port}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: cfg.cookie
        ? cookieAuth(cfg.cookie)
        : 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64'),
    },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'stratum', method, params }),
  });
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 80)}`); }
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

/* ── vardiff ──────────────────────────────────────────────────────────────── */

const pow2 = (x) => 2 ** Math.max(0, Math.round(Math.log2(Math.max(x, 1e-9))));

/* Sized for SHA-256 hardware. At 15 s/share: a 1 TH/s Bitaxe wants ~3500, a
   200 TH/s S21 ~700,000, a 1 PH/s fleet ~3.5 million. Starting at 2^13 puts
   a Bitaxe one step from home and lets an S21 climb in three or four. */
const VARDIFF = {
  target:    Number(process.env.VARDIFF_TARGET   || 15),
  retarget:  Number(process.env.VARDIFF_RETARGET || 60),
  minShares: 20,
  min:       Number(process.env.VARDIFF_MIN      || 1),
  max:       Number(process.env.VARDIFF_MAX      || 2 ** 34),
  start:     Number(process.env.VARDIFF_START    || 2 ** 13),
  maxStep:   8,
  tolerance: 0.3,
};

/** Pure. Next difficulty from shares observed in a window. */
function nextDifficulty(cur, shares, secs, v = VARDIFF) {
  if (secs <= 0) return cur;
  /* An empty window measures nothing: step down gently and look again. */
  if (shares === 0) return Math.max(v.min, pow2(cur / 2));
  const ratio = (shares / secs) / (1 / v.target);
  if (Math.abs(ratio - 1) < v.tolerance) return cur;
  /* Damped by a square root: a handful of shares carries tens of percent of
     error, and undamped moves ring around the answer. */
  let next = cur * Math.sqrt(ratio);
  next = Math.min(next, cur * v.maxStep);
  next = Math.max(next, cur / v.maxStep);
  /* Damping and power-of-two rounding can cancel out one notch short of the
     answer forever; guarantee a step when the direction is clear. */
  let out = pow2(next);
  if (out === cur) out = ratio > 1 ? cur * 2 : cur / 2;
  return Math.min(v.max, Math.max(v.min, pow2(out)));
}

/* ── metering ─────────────────────────────────────────────────────────────
 *
 * Hashrate is an ESTIMATE from a Poisson process: at difficulty d a share
 * costs d · 2^32 hashes on average, so the rate is difficulty summed over a
 * window divided by its length. No rate is published until the window holds
 * enough shares to support one: 1/sqrt(n) is ±100% at one share. */

const CHAIN_NAME = process.env.CHAIN_NAME || 'bitcoin-cash';
const BUCKET_MS = 60_000;
const WINDOW_BUCKETS = Number(process.env.WINDOW_MINUTES || 15);
const SHORT_BUCKETS = Number(process.env.SHORT_WINDOW_MINUTES || 5);
const MIN_SHARES_SHORT = 8;
const MIN_SHARES_FOR_RATE = 20;

class ShareMeter {
  constructor() { this.workers = new Map(); }

  touch(client, now = Date.now()) {
    const k = client.worker;
    if (!this.workers.has(k)) {
      this.workers.set(k, {
        worker: k, account: client.account, rig: client.rig,
        accepted: 0, rejected: 0, sumDiff: 0,
        firstSeen: now, lastShare: null,
        buckets: new Map(),
      });
    }
    return this.workers.get(k);
  }

  record(client, ok, now = Date.now(), diff = client.difficulty) {
    const w = this.touch(client, now);
    if (!ok) { w.rejected++; return; }
    w.accepted++; w.sumDiff += diff; w.lastShare = now;
    const b = Math.floor(now / BUCKET_MS);
    const cur = w.buckets.get(b) || { diff: 0, n: 0 };
    cur.diff += diff; cur.n += 1;
    w.buckets.set(b, cur);
    for (const k of w.buckets.keys()) if (k <= b - WINDOW_BUCKETS) w.buckets.delete(k);
  }

  static window(w, now = Date.now()) {
    const b = Math.floor(now / BUCKET_MS);
    let diff = 0, n = 0;
    for (const [k, v] of w.buckets) if (k > b - WINDOW_BUCKETS) { diff += v.diff; n += v.n; }
    const edge = (b - WINDOW_BUCKETS + 1) * BUCKET_MS;
    const secs = (now - Math.max(edge, w.firstSeen)) / 1000;
    if (n < MIN_SHARES_FOR_RATE || secs <= 0) return { hs: null, shares: n, secs };
    return { hs: (diff * HASHES_PER_DIFF1) / secs, shares: n, secs, err: 1 / Math.sqrt(n) };
  }

  byAccount(now = Date.now()) {
    const out = new Map();
    for (const w of this.workers.values()) {
      const a = out.get(w.account) || {
        account: w.account, rigs: 0, accepted: 0, rejected: 0, sumDiff: 0,
        firstSeen: w.firstSeen, lastShare: null, winDiff: 0, winShares: 0, winSecs: 0,
        shortDiff: 0, shortShares: 0,
      };
      a.rigs++; a.accepted += w.accepted; a.rejected += w.rejected; a.sumDiff += w.sumDiff;
      a.meanDiff = a.accepted > 0 ? a.sumDiff / a.accepted : 0;
      a.firstSeen = Math.min(a.firstSeen, w.firstSeen);
      a.lastShare = Math.max(a.lastShare || 0, w.lastShare || 0) || null;
      const b = Math.floor(now / BUCKET_MS);
      for (const [k, v] of w.buckets) {
        if (k > b - WINDOW_BUCKETS) { a.winDiff += v.diff; a.winShares += v.n; }
        if (k > b - SHORT_BUCKETS)  { a.shortDiff += v.diff; a.shortShares += v.n; }
      }
      const edge = (b - WINDOW_BUCKETS + 1) * BUCKET_MS;
      a.winSecs = Math.max(a.winSecs, (now - Math.max(edge, a.firstSeen)) / 1000);
      out.set(w.account, a);
    }
    for (const a of out.values()) {
      a.hs = (a.winShares >= MIN_SHARES_FOR_RATE && a.winSecs > 0)
        ? (a.winDiff * HASHES_PER_DIFF1) / a.winSecs : null;
      a.err = a.winShares > 0 ? 1 / Math.sqrt(a.winShares) : null;
      const shortSecs = Math.min(a.winSecs, SHORT_BUCKETS * BUCKET_MS / 1000);
      a.shortHs = (a.shortShares >= MIN_SHARES_SHORT && shortSecs > 0)
        ? (a.shortDiff * HASHES_PER_DIFF1) / shortSecs : null;
      a.shortErr = a.shortShares > 0 ? 1 / Math.sqrt(a.shortShares) : null;
    }
    return [...out.values()];
  }

  static human(hs) {
    const u = ['H/s', 'KH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
    let i = 0; while (hs >= 1000 && i < u.length - 1) { hs /= 1000; i++; }
    return `${hs.toFixed(hs < 10 ? 2 : 1)} ${u[i]}`;
  }

  report(now = Date.now()) {
    const rows = this.byAccount(now);
    if (rows.length === 0) return 'no workers yet';
    const fmt = (hs, err, shares, gate) => hs === null
      ? `warming ${shares}/${gate}`.padStart(18)
      : `${ShareMeter.human(hs)} ±${Math.round(err * 100)}%`.padStart(18);
    const lines = rows.map((a) => {
      const idle = a.lastShare ? `${Math.round((now - a.lastShare) / 1000)}s ago` : 'never';
      return `    ${a.account.padEnd(16)} rigs ${String(a.rigs).padStart(3)}`
           + `  acc ${String(a.accepted).padStart(5)}`
           + `  avgdiff ${String(Math.round(a.meanDiff || 0)).padStart(9)}`
           + `  rej ${String(a.rejected).padStart(3)}`
           + `  now ${fmt(a.shortHs, a.shortErr, a.shortShares, MIN_SHARES_SHORT)}`
           + `  ${WINDOW_BUCKETS}m ${fmt(a.hs, a.err, a.winShares, MIN_SHARES_FOR_RATE)}`
           + `  last ${idle}`;
    });
    return `by account — "now" is a ${SHORT_BUCKETS}-min estimate, "${WINDOW_BUCKETS}m" the longer average`
         + `\n${lines.join('\n')}`;
  }
}

/* ── worker names ─────────────────────────────────────────────────────────
 *
 * A username may carry its own payout address, for an operator who chose not
 * to store one here:   ADDRESS.RIG   (the bitcoincash: prefix optional).
 * Unambiguous to split: CashAddr's charset and base58 both exclude '.'.
 *
 * Returns null for an ordinary worker name. Throws for something that
 * announces itself as an address (a CashAddr prefix) but does not decode, so
 * a typo is refused at authorize rather than discovered when a block pays
 * nobody. A prefix-less string that does not decode is simply a name. */
function parseWorkerPayout(username) {
  const dot = username.indexOf('.');
  const head = (dot === -1 ? username : username.slice(0, dot)).trim();
  const rig = dot === -1 ? '' : username.slice(dot + 1).trim();
  const announced = /^(bitcoincash|bchtest|bchreg):/i.test(head);
  let script;
  try { script = addressToScript(head); } catch (e) { if (announced) throw e; return null; }
  if (!script) return null;
  const account = 'ext' + sha256(Buffer.from(head.toLowerCase())).toString('hex').slice(0, 6);
  return { target: { kind: 'fixed', address: head }, rig: rig || 'rig1', account };
}

/* What the dashboard calls a miner that supplied its own address: the
   operator's label, not 50 characters of address. The hash suffix appears
   only when a second, different address is in play. */
function displayAccount(supplied, jobs) {
  const name = (process.env.WORKER_ACCOUNT || '').trim();
  if (!name) return supplied.account;
  return jobs.targets.size > 1 ? `${name}-${supplied.account.slice(3, 7)}` : name;
}

/* ── jobs ─────────────────────────────────────────────────────────────────── */

const EN1_SIZE = 4, EN2_SIZE = 4;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const TAG = process.env.COINBASE_TAG || '/solo/';

class JobManager {
  /* Jobs are keyed by PAYOUT TARGET: the coinbase pays the address, so two
     miners paying different addresses cannot share a job. The common case is
     exactly one target.

     There is deliberately no "pay into the node's wallet" target: the node
     package ships its wallet disabled. */
  constructor(defaultTarget) {
    this.jobs = new Map(); this.seq = 0;
    this.targets = new Map();
    this.lastTemplate = null;
    this.defaultKey = defaultTarget ? this.addTarget(defaultTarget) : null;
  }

  static key(t) { return String(t.address).toLowerCase(); }

  addTarget(t) {
    const key = JobManager.key(t);
    if (this.targets.has(key)) return key;
    addressToScript(t.address);                     // throws on a bad address
    this.targets.set(key, { ...t, key, current: null });
    return key;
  }

  /* Capped: a target costs a coinbase per template, and the worker name is
     attacker-controlled on any LAN the stratum is reachable from. */
  static MAX_TARGETS = 8;

  async ensureTarget(t) {
    const key = JobManager.key(t);
    if (this.targets.has(key)) return key;
    if (this.targets.size >= JobManager.MAX_TARGETS) {
      throw new Error(`too many distinct payout addresses (max ${JobManager.MAX_TARGETS})`);
    }
    this.addTarget(t);
    if (this.lastTemplate) this.buildFor(this.targets.get(key), this.lastTemplate, false);
    return key;
  }

  jobFor(key) {
    if (!key) return null;
    const t = this.targets.get(key) || (this.defaultKey ? this.targets.get(this.defaultKey) : null);
    return t ? t.current : null;
  }

  /* `force` rebuilds even when the template looks unchanged (periodic
     transaction refresh). Returns the first job built, or null. */
  async refresh(force = false) {
    const t = await rpc('getblocktemplate', [{}]);
    const prev = this.lastTemplate;
    const unchanged = prev
      && prev.previousblockhash === t.previousblockhash
      && (prev.transactions || []).length === (t.transactions || []).length;
    const anyFresh = [...this.targets.values()].some((x) => !x.current);
    if (unchanged && !anyFresh && !force) return null;
    if (this.targets.size === 0) { this.lastTemplate = t; return null; }

    /* Only a MOVED TIP orphans the previous jobs. New transactions on the same
       prevhash leave blocks found against the old job perfectly valid. */
    const tipMoved = prev !== null && prev.previousblockhash !== t.previousblockhash;
    if (tipMoved) for (const j of this.jobs.values()) j.stale = true;
    this.lastTemplate = t;

    let first = null;
    for (const target of this.targets.values()) {
      try {
        const job = this.buildFor(target, t, tipMoved);
        if (!first) first = job;
      } catch (e) {
        log(`! target ${target.key}: ${e.message} — no work for it this round`);
      }
    }
    return first;
  }

  buildFor(target, t, tipMoved) {
    const payoutScript = addressToScript(target.address);
    const txs = t.transactions || [];
    const { coinb1, coinb2 } = splitCoinbase({
      height: t.height, value: t.coinbasevalue, script: payoutScript,
      en1Size: EN1_SIZE, en2Size: EN2_SIZE, tag: TAG,
    });
    const others = txs.map((x) => rev(Buffer.from(x.txid || x.hash, 'hex')));
    const job = {
      id: (++this.seq).toString(16).padStart(8, '0'),
      height: t.height, prevhash: t.previousblockhash,
      coinb1, coinb2, branch: merkleBranch(others),
      version: t.version, bits: t.bits, curtime: t.curtime, mintime: t.mintime,
      target: targetFromBits(t.bits), txs, txCount: txs.length,
      payoutAddress: target.address, targetKey: target.key,
      stale: false, tipMoved,
    };
    this.jobs.set(job.id, job);
    const keep = 8 * Math.max(1, this.targets.size);
    while (this.jobs.size > keep) this.jobs.delete(this.jobs.keys().next().value);
    target.current = job;
    log(`job ${job.id} height ${job.height} txs ${job.txCount} branch ${job.branch.length}`
        + (this.targets.size > 1 ? ` [${target.key.slice(0, 24)}]` : ''));
    return job;
  }

  notifyParams(job, clean) {
    return [
      job.id,
      prevhashToStratum(job.prevhash),
      job.coinb1.toString('hex'),
      job.coinb2.toString('hex'),
      job.branch.map((b) => b.toString('hex')),
      (job.version >>> 0).toString(16).padStart(8, '0'),
      job.bits,
      job.curtime.toString(16).padStart(8, '0'),
      clean,
    ];
  }
}

/* ── server ───────────────────────────────────────────────────────────────── */

class StratumServer {
  constructor({ port = 3333, jobs }) {
    this.port = port; this.jobs = jobs; this.clients = new Set();
    this.meter = new ShareMeter();
    this.blocks = [];
    this.shares = [];
    this.startedAt = Date.now();
    this.lastDifficulty = new Map();
    this.probes = 0;
  }

  start() {
    this.server = net.createServer((sock) => this.onConnect(sock));
    return new Promise((r) => this.server.listen(this.port, () => {
      log(`stratum listening on ${this.server.address().port}`); r(this.server.address().port);
    }));
  }

  stop() { for (const c of this.clients) c.sock.destroy(); return new Promise((r) => this.server.close(r)); }

  onConnect(sock) {
    const client = {
      sock, id: randomBytes(4).toString('hex'),
      /* Random, not sequential: a counter resets on restart and would hand a
         reconnecting miner the extranonce1 it already searched. */
      en1: randomBytes(EN1_SIZE), difficulty: VARDIFF.start, authorized: false, buf: '',
      worker: null, account: null, rig: null, subscribed: false,
      versionMask: 0,                       // 0 until mining.configure negotiates one
      vdSince: Date.now(), vdShares: 0,
      prevDiff: null, prevDiffUntil: 0,
      staleBlocks: 0,
    };
    this.clients.add(client);
    sock.setNoDelay(true);
    sock.on('data', (d) => {
      client.buf += d.toString('utf8');
      /* A peer that never sends a newline must not grow this without bound. */
      if (client.buf.length > 64 * 1024) { sock.destroy(); return; }
      let i;
      while ((i = client.buf.indexOf('\n')) >= 0) {
        const line = client.buf.slice(0, i).trim();
        client.buf = client.buf.slice(i + 1);
        if (line) this.onMessage(client, line).catch((e) => log(`! ${client.id}: ${e.message}`));
      }
    });
    sock.on('error', (e) => log(`! ${client.id} socket: ${e.message}`));
    sock.on('close', () => {
      this.clients.delete(client);
      if (client.subscribed) log(`- client ${client.id}`
          + (client.worker ? ` ("${client.worker}")` : '')
          + (client.staleBlocks ? ` — ${client.staleBlocks} stale` : ''));
      else if (++this.probes % 20 === 0) log(`(${this.probes} probe connections ignored)`);
    });
  }

  send(client, obj) {
    if (!client.sock.destroyed) client.sock.write(JSON.stringify(obj) + '\n');
  }

  async onMessage(client, line) {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params = [] } = msg;

    switch (method) {
      case 'mining.configure': {
        /* BIP310. Answer only the extensions we support; every other one is
           reported false, which tells the miner not to use it. */
        const exts = Array.isArray(params[0]) ? params[0] : [];
        const opts = (params[1] && typeof params[1] === 'object') ? params[1] : {};
        const result = {};
        for (const ext of exts) {
          if (ext === 'version-rolling') {
            const asked = parseInt(opts['version-rolling.mask'] || 'ffffffff', 16) >>> 0;
            client.versionMask = (asked & VERSION_MASK) >>> 0;
            result['version-rolling'] = client.versionMask !== 0;
            result['version-rolling.mask'] = client.versionMask.toString(16).padStart(8, '0');
          } else {
            result[ext] = false;
          }
        }
        this.send(client, { id, error: null, result });
        if (client.versionMask) log(`  ${client.id} version rolling, mask ${client.versionMask.toString(16)}`);
        break;
      }

      case 'mining.subscribe': {
        const sid = client.id;
        this.send(client, {
          id, error: null,
          result: [[['mining.set_difficulty', sid], ['mining.notify', sid]],
                   client.en1.toString('hex'), EN2_SIZE],
        });
        client.subscribed = true;
        log(`+ ${client.id} from ${client.sock.remoteAddress} subscribe (${params[0] || 'unknown miner'})`);
        break;
      }

      case 'mining.authorize': {
        /* The username is a WORKER NAME unless it carries an address. Any
           name is accepted and kept for per-worker stats; it never decides
           where money goes except through a validated address. */
        const rawUser = String(params[0] || 'anonymous').slice(0, 200);
        let supplied = null;
        client.payoutKey = this.jobs.defaultKey;
        try {
          supplied = parseWorkerPayout(rawUser);
          if (supplied) client.payoutKey = await this.jobs.ensureTarget(supplied.target);
        } catch (e) {
          log(`  ${client.id} refused: ${e.message}`);
          this.send(client, { id, error: [24, `payout address refused: ${e.message}`, null], result: false });
          return;
        }
        if (!supplied && !this.jobs.defaultKey) {
          log(`  ${client.id} refused: no payout address supplied`);
          this.send(client, { id, error: [24, 'this server stores no payout address; authorize as BCH_ADDRESS.RIG', null], result: false });
          return;
        }
        client.worker = supplied ? `${displayAccount(supplied, this.jobs)}.${supplied.rig}` : rawUser;
        const dot = client.worker.indexOf('.');
        client.account = dot === -1 ? client.worker : client.worker.slice(0, dot);
        client.rig = dot === -1 ? '' : client.worker.slice(dot + 1);

        /* `d=N` in the password: the de-facto convention for a starting
           difficulty. Vardiff still corrects from there. */
        const pass = String(params[1] || '');
        const dReq = /(?:^|[_,;&])d=(\d+(?:\.\d+)?)/.exec(pass);
        if (dReq) {
          const asked = Number(dReq[1]);
          client.difficulty = Math.min(VARDIFF.max, Math.max(VARDIFF.min, pow2(asked)));
          log(`  ${client.id} requested difficulty ${asked} -> using ${client.difficulty}`);
        } else if (this.lastDifficulty.has(client.worker)) {
          client.difficulty = this.lastDifficulty.get(client.worker);
        }

        client.authorized = true;
        client.vdSince = Date.now(); client.vdShares = 0;
        this.meter.touch(client);
        this.send(client, { id, error: null, result: true });
        log(`  ${client.id} authorized "${client.worker}"`);
        this.send(client, { id: null, method: 'mining.set_difficulty', params: [client.difficulty] });
        const job = this.jobs.jobFor(client.payoutKey);
        if (job) this.send(client, { id: null, method: 'mining.notify', params: this.jobs.notifyParams(job, true) });
        break;
      }

      case 'mining.submit': {
        const [, jobId, en2hex, ntimeHex, nonceHex, vbitsHex] = params;
        const r = await this.onSubmit(client, jobId, en2hex, ntimeHex, nonceHex, vbitsHex);
        if (client.authorized) this.meter.record(client, r.ok, Date.now(), r.diff ?? client.difficulty);
        this.send(client, r.ok
          ? { id, error: null, result: true }
          : { id, error: [r.code || 23, r.reason, null], result: false });
        break;
      }

      case 'mining.extranonce.subscribe':
        /* We never change extranonce1 mid-session; saying so is harmless. */
        this.send(client, { id, error: null, result: false });
        break;

      case 'mining.suggest_difficulty': {
        const asked = Number(params[0]);
        if (asked > 0 && !client.authorized) {
          client.difficulty = Math.min(VARDIFF.max, Math.max(VARDIFF.min, pow2(asked)));
        }
        if (id !== undefined && id !== null) this.send(client, { id, error: null, result: true });
        break;
      }

      default:
        if (id !== undefined && id !== null) this.send(client, { id, error: [20, `unsupported method ${method}`, null], result: null });
    }
  }

  /* The header exactly as the miner hashed it. Exported for the selftest. */
  static header(job, merkle, ntimeHex, nonceHex, version) {
    return Buffer.concat([
      u32le(version), rev(Buffer.from(job.prevhash, 'hex')), merkle,
      u32le(parseInt(ntimeHex, 16)), rev(Buffer.from(job.bits, 'hex')),
      u32le(parseInt(nonceHex, 16)),
    ]);
  }

  async onSubmit(client, jobId, en2hex, ntimeHex, nonceHex, vbitsHex) {
    if (!client.authorized) return { ok: false, code: 24, reason: 'not authorized' };
    const job = this.jobs.jobs.get(jobId);
    if (!job) return { ok: false, code: 21, reason: 'job not found' };

    const hex8 = /^[0-9a-fA-F]{8}$/;
    if (!hex8.test(String(ntimeHex)) || !hex8.test(String(nonceHex))) {
      return { ok: false, code: 20, reason: 'malformed ntime or nonce' };
    }
    const en2 = Buffer.from(String(en2hex), 'hex');
    if (en2.length !== EN2_SIZE) return { ok: false, code: 20, reason: 'bad extranonce2 size' };

    /* ntime may roll forward, but not back past the median-time-past bound
       the template gave, nor implausibly far ahead (the node allows 2h). */
    const ntime = parseInt(ntimeHex, 16);
    if (job.mintime && ntime < job.mintime) return { ok: false, code: 20, reason: 'ntime too old' };
    if (ntime > Math.floor(Date.now() / 1000) + 7000) return { ok: false, code: 20, reason: 'ntime too new' };

    let version = job.version >>> 0;
    if (vbitsHex !== undefined && vbitsHex !== null) {
      if (!hex8.test(String(vbitsHex))) return { ok: false, code: 20, reason: 'malformed version bits' };
      const vbits = parseInt(vbitsHex, 16) >>> 0;
      if ((vbits & ~client.versionMask) >>> 0) {
        return { ok: false, code: 20, reason: 'version bits outside the negotiated mask' };
      }
      version = ((version & ~client.versionMask) | (vbits & client.versionMask)) >>> 0;
    }

    const coinbase = Buffer.concat([job.coinb1, client.en1, en2, job.coinb2]);
    const merkle = foldBranch(sha256d(coinbase), job.branch);
    const header = StratumServer.header(job, merkle, ntimeHex, nonceHex, version);
    const hash = hashToBig(sha256d(header));

    /* Vardiff grace: work handed out before a retarget was solved against the
       OLD difficulty. Accept against the easier of the two for a short window;
       credit per share by what it actually achieved. */
    const graceOn = client.prevDiff !== null && Date.now() < client.prevDiffUntil;
    const effDiff = graceOn ? Math.min(client.difficulty, client.prevDiff) : client.difficulty;

    /* A share that makes a VALID BLOCK is never rejected for being too easy:
       on regtest the network target is far easier than difficulty 1. */
    if (hash > targetForDifficulty(effDiff) && hash > job.target)
      return { ok: false, code: 23, reason: 'low difficulty share' };

    client.vdShares++;
    const achieved = Number((DIFF1 * 1000000n) / (hash || 1n)) / 1000000;
    const credit = achieved >= client.difficulty ? client.difficulty : effDiff;
    const assigned = client.difficulty;
    const shouldLog = client.vdShares <= 3 || client.vdShares % 100 === 0;
    if (client.vdShares >= VARDIFF.minShares) this.retarget(client);

    this.shares.push({ t: Date.now(), achieved, assigned, worker: client.worker });
    if (this.shares.length > 2000) this.shares.shift();

    if (shouldLog)
      log(`  ${client.id} share achieved ${achieved.toFixed(1)} vs ${assigned} assigned, credited ${credit}`
          + `${graceOn ? `, grace floor ${effDiff}` : ''}`);

    if (hash <= job.target) {
      /* Against a moved tip it is an orphan by construction; don't spend the
         RPC, but credit the share — the miner could not have known. */
      if (job.stale) {
        client.staleBlocks += 1;
        log(`  (stale solution on job ${job.id} h${job.height}, not submitted)`);
        return { ok: true, diff: credit };
      }
      log(`  *** ${client.id} BLOCK at height ${job.height} ***`);
      const block = Buffer.concat([
        header, varint(1 + job.txs.length), coinbase,
        ...job.txs.map((t) => Buffer.from(t.data, 'hex')),
      ]);
      try {
        const res = await rpc('submitblock', [block.toString('hex')]);
        if (res === null) {
          for (const j of this.jobs.jobs.values()) j.stale = true;
          log(`  *** ACCEPTED — height ${job.height} -> ${job.payoutAddress} (found by "${client.worker}") ***`);
          this.lastBlock = { height: job.height, address: job.payoutAddress, worker: client.worker,
            hash: rev(sha256d(header)).toString('hex') };
          this.blocks.push({
            chain: CHAIN_NAME, height: job.height, hash: this.lastBlock.hash,
            address: job.payoutAddress, worker: client.worker, foundAt: Date.now(),
          });
          if (this.blocks.length > 500) this.blocks.shift();
          /* Pull the next template now rather than at the next poll. */
          this.onTip?.();
        } else {
          /* The SHARE was valid; only the block lost. Rejecting the share
             would blame the miner for our latency. */
          log(`  !!! block not accepted (${res}) — share still credited`);
        }
      } catch (e) { log(`  !!! submitblock failed: ${e.message}`); }
    }
    return { ok: true, diff: credit };
  }

  setDifficulty(client, next, now = Date.now()) {
    const from = client.difficulty;
    client.prevDiff = from;
    client.prevDiffUntil = now + 60_000;
    client.difficulty = next;
    this.lastDifficulty.set(client.worker, next);
    this.send(client, { id: null, method: 'mining.set_difficulty', params: [next] });
    const job = this.jobs.jobFor(client.payoutKey);
    if (job) this.send(client, { id: null, method: 'mining.notify', params: this.jobs.notifyParams(job, false) });
    log(`  ${client.id} difficulty ${from} -> ${next} ("${client.worker}")`);
  }

  retarget(client, now = Date.now()) {
    const secs = (now - client.vdSince) / 1000;
    const next = nextDifficulty(client.difficulty, client.vdShares, secs);
    client.vdSince = now; client.vdShares = 0;
    if (next !== client.difficulty) this.setDifficulty(client, next, now);
  }

  vardiffPass(now = Date.now()) {
    for (const c of this.clients) {
      if (!c.authorized) continue;
      const secs = (now - c.vdSince) / 1000;
      if (secs < VARDIFF.retarget && c.vdShares < VARDIFF.minShares) continue;
      if (c.vdShares > 0 && c.vdShares < 5 && secs < VARDIFF.retarget * 4) continue;
      if (c.vdShares === 0) {
        const acct = this.meter.byAccount(now).find((a) => a.account === c.account);
        const rate = (acct && (acct.hs || acct.shortHs)) || 0;
        const expected = rate > 0 ? (c.difficulty * HASHES_PER_DIFF1) / rate : VARDIFF.retarget;
        if (secs < Math.max(VARDIFF.retarget * 4, expected * 4)) continue;
      }
      this.retarget(c, now);
    }
  }

  broadcast(clean) {
    for (const c of this.clients) {
      if (!c.authorized) continue;
      const j = this.jobs.jobFor(c.payoutKey);
      if (j) this.send(c, { id: null, method: 'mining.notify', params: this.jobs.notifyParams(j, clean) });
    }
  }
}

/* ── pure selftest: no daemon, injected clock ─────────────────────────────── */

function meterSelftest(check) {
  const mk = (w, d = 1) => { const i = w.indexOf('.'); return {
    worker: w, account: i === -1 ? w : w.slice(0, i),
    rig: i === -1 ? '' : w.slice(i + 1), difficulty: d }; };
  const T = 1_700_000_000_000;

  { // difficulty 1, from first principles
    const exact = Number((1n << 256n) / DIFF1);
    check('SHA-256d diff-1 is 2^32 hashes (2^256 / (0xffff<<208), within 0.002%)',
          Math.abs(exact - HASHES_PER_DIFF1) / HASHES_PER_DIFF1 < 2e-5, exact);
    check('it is NOT the scrypt figure 2^16', HASHES_PER_DIFF1 !== 65536);
    check('mainnet genesis bits 1d00ffff is exactly difficulty 1',
          diffOfTarget(targetFromBits('1d00ffff')) === 1, diffOfTarget(targetFromBits('1d00ffff')));
    check('targetForDifficulty(1) is the diff-1 target', targetForDifficulty(1) === DIFF1);
    check('fractional difficulty 0.5 doubles the target', targetForDifficulty(0.5) === DIFF1 * 2n);
  }

  { // addresses: published CashAddr spec vectors and the legacy equivalents
    NETWORK = 'main';
    const h = '76a04053bda0a88bda5177b86a15c3b29f559873';
    check('CashAddr P2PKH spec vector decodes',
          addressToScript('bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a').toString('hex') === `76a914${h}88ac`);
    check('the same address without its prefix decodes the same',
          addressToScript('qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a').toString('hex') === `76a914${h}88ac`);
    check('upper-case CashAddr decodes', addressToScript('BITCOINCASH:QPM2QSZNHKS23Z7629MMS6S4CWEF74VCWVY22GDX6A').toString('hex') === `76a914${h}88ac`);
    check('CashAddr P2SH spec vector decodes to a P2SH script',
          addressToScript('bitcoincash:ppm2qsznhks23z7629mms6s4cwef74vcwvn0h829pq').toString('hex') === `a914${h}87`);
    check('legacy 1… is the same P2PKH', addressToScript('1BpEi6DfDAUFd7GtittLSdBeYJvcoaVggu').toString('hex') === `76a914${h}88ac`);
    const throws = (f) => { try { f(); return false; } catch { return true; } };
    check('one flipped character is refused', throws(() => addressToScript('bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6b')));
    check('mixed case is refused', throws(() => addressToScript('bitcoincash:Qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a')));
    check('a testnet address is refused on mainnet', throws(() => addressToScript('bchtest:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a')));
    check('a Litecoin address is refused', throws(() => addressToScript('LVg2kJoFNg45Nbpy53h7Fe1wKyeXVRhMH9')));
    check('a plain worker name is not an address', parseWorkerPayout('awm_00001.s21') === null);
    check('ADDRESS.RIG is parsed', parseWorkerPayout('bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a.s21')?.rig === 's21');
    check('a prefixed address with a typo is refused, not treated as a name',
          throws(() => parseWorkerPayout('bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6b.s21')));
  }

  { // coinbase never under the minimum transaction size
    const s = splitCoinbase({ height: 1, value: 1, script: Buffer.alloc(25), en1Size: 4, en2Size: 4, tag: '' });
    check(`coinbase padded to >= ${MIN_TX_SIZE} bytes`, s.size >= MIN_TX_SIZE, s.size);
  }

  { // confidence gate
    const m = new ShareMeter(), c = mk('awm.s21');
    m.record(c, true, T);
    check('1 share publishes no rate', m.byAccount(T + 600)[0].hs === null);
    for (let i = 1; i < MIN_SHARES_FOR_RATE; i++) m.record(c, true, T + i * 10);
    const a = m.byAccount(T + 200)[0];
    check(`${MIN_SHARES_FOR_RATE} shares publishes a rate`, a.hs !== null);
    check('error bar shown is 1/sqrt(n)', Math.round(a.err * 100) === 22, Math.round(a.err * 100));
  }

  { // the rate under the SHA-256d convention
    const m = new ShareMeter(), c = mk('awm.s21');
    for (let i = 0; i < 600; i++) m.record(c, true, T + i * 100);
    const hs = m.byAccount(T + 60_000)[0].hs;
    const want = 600 * 2 ** 32 / 60;      // 42.9 GH/s
    check(`600 diff-1 shares in 60s reads ~${ShareMeter.human(want)}`,
          Math.abs(hs - want) / want < 0.02, ShareMeter.human(hs));
  }

  { // a rig that dies
    const m = new ShareMeter(), c = mk('awm.s19');
    for (let i = 0; i < 200; i++) m.record(c, true, T + i * 100);
    const dead = m.byAccount(T + 20_000 + 16 * 60_000)[0];
    check('rig silent 16 min: rate WITHDRAWN, not stale-high', dead.hs === null);
    check('dead rig keeps its lifetime total', dead.sumDiff === 200, dead.sumDiff);
  }

  { // vardiff converges for real SHA-256 hardware
    const V = { ...VARDIFF, target: 15, min: 1 };
    const settle = (hs) => {
      let d = VARDIFF.start;
      for (let i = 0; i < 40; i++) d = nextDifficulty(d, Math.round((hs * 60) / (d * HASHES_PER_DIFF1)), 60, V);
      return d;
    };
    const ideal = (hs) => pow2((hs * V.target) / HASHES_PER_DIFF1);
    for (const [name, hs] of [['1.2 TH/s Bitaxe', 1.2e12], ['110 TH/s S19', 110e12], ['200 TH/s S21', 200e12], ['1 PH/s', 1e15]]) {
      const got = settle(hs), want = ideal(hs);
      check(`vardiff settles for ${name} (got ${got}, ideal ${want})`, got >= want / 2 && got <= want * 2, `${got} vs ${want}`);
    }
    check('zero shares steps down by 2x', nextDifficulty(512, 0, 60, V) === 256);
    check('never rises above max', nextDifficulty(VARDIFF.max, 1e6, 60, V) === VARDIFF.max);
  }

  { // version rolling header assembly
    const job = { version: 0x20000000, prevhash: '00'.repeat(32), bits: '207fffff' };
    const mask = 0x1fffe000;
    const v = ((job.version & ~mask) | (0x0fffe000 & mask)) >>> 0;
    check('rolled bits land inside the mask only', v === 0x2fffe000, v.toString(16));
    const h = StratumServer.header(job, Buffer.alloc(32), '00000000', '00000000', v);
    check('header carries the rolled version', h.readUInt32LE(0) === 0x2fffe000);
  }
}

/* ── chain selftest: a synthetic miner drives the whole loop ──────────────── */

async function selftest() {
  let failures = 0;
  const green = (s) => `\x1b[32m${s}\x1b[0m`, red = (s) => `\x1b[31m${s}\x1b[0m`;
  const check = (n, c, d = '') => { if (c) console.log(`  ${green('PASS')} ${n}`); else { console.log(`  ${red('FAIL')} ${n} ${d}`); failures++; } };

  console.log('\n— pure checks —');
  meterSelftest(check);
  if (failures) { console.log(`\n${red(`${failures} failure(s) — stopping before the chain tests.`)}\n`); process.exit(1); }

  console.log('\n— stratum loop (against regtest) —');
  const info = await rpc('getblockchaininfo');
  if (info.chain !== 'regtest') throw new Error(`regtest only, got "${info.chain}"`);
  NETWORK = 'regtest';

  /* The payout addresses come from the node's own wallet ONLY in this test,
     where they also let us ask the node what script each address means. */
  let addr; try { addr = await rpc('getnewaddress'); }
  catch { await rpc('createwallet', ['stratum']).catch(() => {}); addr = await rpc('getnewaddress'); }
  const legacy = await rpc('getnewaddress', ['', 'legacy']).catch(() => null);

  for (const a of [addr, legacy].filter(Boolean)) {
    const v = await rpc('validateaddress', [a]);
    check(`our script for ${a.slice(0, 20)}… matches the node's`,
          addressToScript(a).toString('hex') === v.scriptPubKey, `${addressToScript(a).toString('hex')} vs ${v.scriptPubKey}`);
  }

  const jobs = new JobManager({ kind: 'fixed', address: addr });
  await jobs.refresh();
  const srv = new StratumServer({ port: 0, jobs });
  const port = await srv.start();

  const mine = (useRolling, worker) => new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '', en1 = null, en2size = 4, mask = 0;
    const got = {};
    const to = setTimeout(() => reject(new Error('timed out')), 30000);
    const w = (o) => sock.write(JSON.stringify(o) + '\n');
    sock.on('connect', () => {
      if (useRolling) w({ id: 0, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': 'ffffffff', 'version-rolling.min-bit-count': 2 }] });
      w({ id: 1, method: 'mining.subscribe', params: ['selftest/1.0'] });
    });
    sock.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.id === 0) { got.configured = m.result['version-rolling'] === true; mask = parseInt(m.result['version-rolling.mask'], 16) >>> 0; }
        else if (m.id === 1 && m.result) {
          en1 = Buffer.from(m.result[1], 'hex'); en2size = m.result[2];
          w({ id: 2, method: 'mining.authorize', params: [worker, 'x'] });
        } else if (m.id === 2) got.auth = m.result === true;
        else if (m.method === 'mining.notify' && !got.submitted) {
          got.submitted = true;
          const [jid, , cb1, cb2, branch, ver, bits, ntime] = m.params;
          const en2 = Buffer.alloc(en2size); en2.writeUInt32BE(7);
          const merkle = foldBranch(sha256d(Buffer.concat([Buffer.from(cb1, 'hex'), en1, en2, Buffer.from(cb2, 'hex')])),
            branch.map((b) => Buffer.from(b, 'hex')));
          const vbits = useRolling ? (0x0aaa6000 & mask) >>> 0 : 0;
          const version = useRolling ? ((parseInt(ver, 16) & ~mask) | vbits) >>> 0 : parseInt(ver, 16);
          const target = targetFromBits(bits);
          const job = jobs.jobs.get(jid);
          let nonce = 0;
          for (; nonce <= 0xffffffff; nonce++) {
            const hdr = StratumServer.header(job, merkle, ntime, nonce.toString(16).padStart(8, '0'), version);
            if (hashToBig(sha256d(hdr)) <= target) break;
          }
          const p = [worker, jid, en2.toString('hex'), ntime, nonce.toString(16).padStart(8, '0')];
          if (useRolling) p.push(vbits.toString(16).padStart(8, '0'));
          got.version = version;
          w({ id: 3, method: 'mining.submit', params: p });
        } else if (m.id === 3) {
          got.accepted = m.result === true ? true : (m.error || false);
          /* Negative controls: an unknown job, and rolled bits outside the mask. */
          w({ id: 4, method: 'mining.submit', params: [worker, 'deadbeef', '00000001', '00000000', '00000000'] });
        } else if (m.id === 4) {
          got.rejectedUnknownJob = m.result === false;
          const jid = [...jobs.jobs.keys()].pop();
          w({ id: 5, method: 'mining.submit', params: [worker, jid, '00000002', '00000000', '00000000', 'e0000000'] });
        } else if (m.id === 5) {
          got.rejectedBadMask = m.result === false;
          clearTimeout(to); sock.end(); resolve(got);
        }
      }
    });
    sock.on('error', reject);
  });

  for (const rolling of [false, true]) {
    const before = (await rpc('getblockchaininfo')).blocks;
    const r = await mine(rolling, rolling ? 'awm.s21' : 'awm.bitaxe');
    const label = rolling ? 'with version rolling' : 'without version rolling';
    if (rolling) check('mining.configure negotiated version rolling', r.configured);
    check(`${label}: worker name that is NOT an address was accepted`, r.auth);
    check(`${label}: share accepted`, r.accepted === true, JSON.stringify(r.accepted));
    check(`${label}: unknown job refused`, r.rejectedUnknownJob);
    check(`${label}: version bits outside the mask refused`, r.rejectedBadMask);
    await new Promise((res) => setTimeout(res, 500));
    const after = await rpc('getblockchaininfo');
    check(`${label}: block landed on chain (${before} -> ${after.blocks})`, after.blocks === before + 1);
    const won = await rpc('getblock', [await rpc('getblockhash', [after.blocks]), 2]);
    check(`${label}: block header version is what the miner hashed (${(won.version >>> 0).toString(16)})`,
          (won.version >>> 0) === r.version, `${(won.version >>> 0).toString(16)} vs ${r.version.toString(16)}`);
    const out = won.tx[0].vout[0].scriptPubKey;
    const paid = out.addresses?.[0] ?? out.address;
    check(`${label}: chain says the coinbase pays the configured address`, paid === addr, `daemon says ${paid}`);
    check(`${label}: server recorded the block and credited the worker separately`,
          srv.lastBlock?.height === after.blocks && srv.lastBlock.worker !== srv.lastBlock.address);
    await jobs.refresh();
  }

  await srv.stop();
  console.log(`\n${failures === 0 ? green('Full stratum loop verified end to end.') : red(`${failures} failure(s).`)}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

/* ── stats API ────────────────────────────────────────────────────────────
 *
 * A read-only JSON snapshot for the dashboard, bound to loopback ONLY: it is
 * between two processes in one container, never something a miner or a
 * browser connects to. Everything is derived from state the meter and server
 * already keep, so the page and the log line cannot drift apart. */
function statsSnapshot(srv, now = Date.now()) {
  const accounts = srv.meter.byAccount(now).map((a) => ({
    account: a.account, rigs: a.rigs, accepted: a.accepted, rejected: a.rejected,
    billableDiff: a.sumDiff, meanDiff: a.meanDiff ?? 0,
    hashrate: a.hs, hashrateErr: a.err,
    hashrateShort: a.shortHs, hashrateShortErr: a.shortErr,
    windowShares: a.winShares, lastShareAt: a.lastShare,
  }));
  const workers = [];
  for (const w of srv.meter.workers.values()) {
    const win = ShareMeter.window(w, now);
    workers.push({
      worker: w.worker, account: w.account, rig: w.rig,
      accepted: w.accepted, rejected: w.rejected, billableDiff: w.sumDiff,
      hashrate: win.hs, hashrateErr: win.err ?? null, windowShares: win.shares,
      lastShareAt: w.lastShare, firstSeenAt: w.firstSeen,
    });
  }
  const connected = [];
  for (const c of srv.clients) {
    if (!c.authorized) continue;
    connected.push({ worker: c.worker, difficulty: c.difficulty, staleBlocks: c.staleBlocks,
      versionRolling: c.versionMask !== 0 });
  }
  /* Any target's job answers height and network target: all are built from
     the same template. Only the coinbase differs. */
  const job = srv.jobs
    ? srv.jobs.jobFor(srv.jobs.defaultKey)
      ?? [...srv.jobs.targets.values()].map((t) => t.current).find(Boolean)
      ?? null
    : null;
  return {
    ok: true, now,
    startedAt: srv.startedAt,
    uptimeSeconds: Math.round((now - srv.startedAt) / 1000),
    payoutMode: process.env.PAYOUT_MODE || 'unset',
    workerAccount: process.env.WORKER_ACCOUNT || '',
    payoutAddresses: srv.jobs
      ? [...srv.jobs.targets.values()].map((t) => ({
          key: t.key, kind: t.kind, address: t.address, isDefault: t.key === srv.jobs.defaultKey,
        }))
      : [],
    chain: CHAIN_NAME,
    hashesPerDiff1: HASHES_PER_DIFF1,
    windowMinutes: WINDOW_BUCKETS,
    shortWindowMinutes: SHORT_BUCKETS,
    job: job ? { height: job.height, id: job.id, stale: !!job.stale, txCount: job.txCount } : null,
    accounts, workers, connected,
    blocks: srv.blocks,
    shares: srv.shares,
    /* In share-difficulty units, so "how close did that share come" is a
       plain ratio with no second RPC and no unit mismatch. */
    networkDifficulty: job ? diffOfTarget(job.target) : null,
  };
}

function startStatsApi(srv, port) {
  if (!port) return null;
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      const s = JSON.stringify(body);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
      res.end(s);
    };
    if (req.method !== 'GET') return send(405, { ok: false, error: 'GET only' });
    const path = (req.url || '').split('?')[0];
    if (path === '/health') return send(200, { ok: true });
    if (path === '/stats') {
      try { return send(200, statsSnapshot(srv)); }
      catch (e) { return send(500, { ok: false, error: e.message }); }
    }
    return send(404, { ok: false, error: 'not found' });
  });
  server.listen(port, '127.0.0.1', () => log(`stats api on 127.0.0.1:${port}`));
  return server;
}

/* ── run ──────────────────────────────────────────────────────────────────── */

async function run() {
  const addr = (process.env.PAYOUT_ADDRESS || '').trim();
  const mode = process.env.PAYOUT_MODE || (addr ? 'address' : 'unset');

  if (mode === 'unset') {
    /* Deliberately does NOT bind the stratum port: a server that hands out
       work it cannot pay for lets an operator believe they are mining. Serve
       the stats API so the dashboard can say what is missing. */
    const idle = { startedAt: Date.now(), clients: new Set(), meter: new ShareMeter(), blocks: [], shares: [], jobs: null };
    const api = startStatsApi(idle, Number(process.env.STRATUM_API_PORT || 0));
    log('no payout destination chosen — not accepting miners.');
    if (!api) throw new Error('set PAYOUT_ADDRESS: every block this server finds pays it.');
    return;
  }

  /* The network decides which address prefix is acceptable. Retried: the node
     may still be starting when this container comes up. */
  for (let i = 0; ; i++) {
    try { NETWORK = (await rpc('getblockchaininfo')).chain; break; }
    catch (e) { if (i % 6 === 0) log(`waiting for the node: ${e.message}`); await new Promise((r) => setTimeout(r, 5000)); }
  }

  let defaultTarget = null;
  if (mode === 'workerName') {
    log('no address stored; miners must authorize as BCH_ADDRESS.RIG');
  } else {
    if (!addr) throw new Error(`PAYOUT_MODE=${mode} but PAYOUT_ADDRESS is empty.`);
    defaultTarget = { kind: 'fixed', address: addr };
  }

  const jobs = new JobManager(defaultTarget);       // throws now if addr is malformed
  for (;;) {
    try { await jobs.refresh(); break; }
    catch (e) { log(`waiting for a block template: ${e.message}`); await new Promise((r) => setTimeout(r, 5000)); }
  }
  if (defaultTarget) log(`all blocks pay ${addr}`);

  const srv = new StratumServer({ port: Number(process.env.STRATUM_PORT || 3333), jobs });
  await srv.start();
  startStatsApi(srv, Number(process.env.STRATUM_API_PORT || 0));

  /* New tips are detected by polling getbestblockhash once a second, which is
     cheap, and a full template is fetched only when the tip moves or every
     TX_REFRESH_MS to pick up transactions. Against 10-minute blocks a
     sub-second detection delay costs nothing measurable, and it needs no
     ZeroMQ client and no ZeroMQ binding on the node. */
  let best = jobs.lastTemplate?.previousblockhash ?? null;
  let lastFull = Date.now();
  let busy = false;
  const tick = async (forceTip = false) => {
    if (busy) return; busy = true;
    try {
      const tip = await rpc('getbestblockhash');
      const moved = forceTip || tip !== best;
      const due = Date.now() - lastFull >= Number(process.env.TX_REFRESH_MS || 30000);
      if (moved || due) {
        const job = await jobs.refresh(due);
        lastFull = Date.now();
        best = jobs.lastTemplate?.previousblockhash ?? tip;
        /* clean_jobs ONLY when the tip moved: new transactions leave work in
           progress valid, and discarding it costs the miner for nothing. */
        if (job) srv.broadcast(job.tipMoved);
      }
    } catch (e) { log(`! refresh: ${e.message}`); }
    finally { busy = false; }
  };
  srv.onTip = () => tick(true);
  setInterval(tick, Number(process.env.TIP_POLL_MS || 1000));
  setInterval(() => srv.vardiffPass(), 5000);
  const every = Number(process.env.REPORT_SECONDS || 300);
  if (every > 0) setInterval(() => log(srv.meter.report()), every * 1000);
}

const die = (e) => { console.error(`\n\x1b[31m${e.message}\x1b[0m\n`); process.exit(1); };

if (process.argv.includes('--meter')) {
  let f = 0;
  const g = (s) => `\x1b[32m${s}\x1b[0m`, r = (s) => `\x1b[31m${s}\x1b[0m`;
  meterSelftest((n, c, d = '') => { if (c) console.log(`  ${g('PASS')} ${n}`); else { console.log(`  ${r('FAIL')} ${n} ${d}`); f++; } });
  console.log(`\n${f === 0 ? g('pure checks verified.') : r(`${f} failure(s).`)}\n`);
  process.exit(f ? 1 : 0);
} else if (process.argv.includes('--help')) {
  console.log('sha256d-solo.mjs [--meter | --selftest]  (env: RPC_HOST RPC_PORT RPC_COOKIE PAYOUT_MODE PAYOUT_ADDRESS STRATUM_PORT STRATUM_API_PORT)');
} else if (process.argv.includes('--selftest')) selftest().catch(die);
else run().catch(die);
