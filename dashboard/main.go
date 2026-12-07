// bch-dashboard — collector and JSON API for solo Bitcoin Cash mining.
//
// Derived from dogeltc-dashboard's collector, reduced to one chain. Two
// sources, polled on a timer:
//
//   - the stratum's loopback stats API, which already aggregates hashrate,
//     workers and accepted blocks. Nothing is recomputed here that the meter
//     has already computed, so the page and the stratum's log cannot disagree.
//   - the node's RPC, over its cookie file, for height, difficulty, network
//     hashrate and block confirmations.
//
// What it adds is memory: the stratum's windows reset on restart, so samples
// are recorded to disk for the chart and found blocks are kept permanently.
//
// The API keeps dogeltc's per-chain shape (maps keyed by chain name) with a
// single key, so the page's code paths are the ones already proven there.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const chainName = "bitcoin-cash"

var chainOrder = []string{chainName}

// Bitcoin Cash targets one block every 600 seconds.
const blockSeconds = 600.0

// nodeGrace is how long node RPC failures must persist before the node is
// reported unreachable. One failed poll is not an outage: a node validating a
// block, or a full RPC work queue, can miss a single call. Reporting it
// flashed the "Node unreachable" banner for a poll at a time on a healthy
// node. With 30 s polls, a real outage shows within about 90 s.
const nodeGrace = 75 * time.Second

// subsidyBCH is the block subsidy at a height: 50 BCH halving every 210,000
// blocks. Computed rather than hard-coded so it stays right across a halving.
// Fees are not included: a solo coinbase also collects them, so every reward
// shown is a floor, and the page says so.
func subsidyBCH(height uint64) float64 {
	halvings := height / 210000
	if halvings >= 64 {
		return 0
	}
	return 50 / math.Pow(2, float64(halvings))
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// ── stored shapes ──────────────────────────────────────────────────────────

type Sample struct {
	T int64   `json:"t"` // unix ms
	H float64 `json:"h"` // hashrate, H/s
	R float64 `json:"r"` // reject percent
}

type Worker struct {
	WorkerName  string    `json:"workerName"`
	Account     string    `json:"account"`
	Rig         string    `json:"rig"`
	Hashrate    float64   `json:"hashrate"`
	HashrateErr float64   `json:"hashrateErr"`
	Difficulty  float64   `json:"difficulty"`
	SharesValid uint64    `json:"sharesValid"`
	SharesStale uint64    `json:"sharesStale"`
	LastShareAt time.Time `json:"lastShareAt"`
	Status      string    `json:"status"` // active | offline
}

// Block is one block this stratum got accepted. A coinbase is unspendable for
// 100 confirmations, so a freshly found block is real but not yet money.
type Block struct {
	Chain         string    `json:"chain"`
	Height        uint64    `json:"height"`
	Hash          string    `json:"hash"`
	Worker        string    `json:"worker"`
	Address       string    `json:"address"`
	FoundAt       time.Time `json:"foundAt"`
	Reward        float64   `json:"reward"`
	Confirmations int64     `json:"confirmations"`
	Mature        bool      `json:"mature"`
	// Orphaned only on the node's own word: getblock on OUR hash reporting
	// confirmations -1, which is how the node says "known, not in the main
	// chain". A failed or partial lookup is never evidence of an orphan.
	Orphaned bool `json:"orphaned"`
}

type NodeSummary struct {
	Reachable bool   `json:"reachable"`
	Synced    bool   `json:"synced"`
	Height    uint64 `json:"height"`
	Tip       uint64 `json:"tip"`
	Behind    int64  `json:"behind"`
	// Checked is false until the first poll finishes, so the page can say
	// "checking" instead of reading a zero value as "unreachable".
	Checked bool   `json:"checked"`
	Error   string `json:"error,omitempty"`
}

type ChainSummary struct {
	Hashrate     float64     `json:"hashrate"`
	HashrateErr  float64     `json:"hashrateErr"`
	Difficulty   float64     `json:"difficulty"`
	NetHashrate  float64     `json:"netHashrate"`
	BlockReward  float64     `json:"blockReward"`
	BlockSeconds float64     `json:"blockSeconds"`
	BlocksFound  int         `json:"blocksFound"`
	Node         NodeSummary `json:"node"`
	// Expected days to a block at the current hashrate, and the odds over a
	// year: share of network times blocks per day. Zero when there is no rate
	// yet rather than a fabricated number.
	ExpectedDays float64   `json:"expectedDays"`
	OddsPerYear  float64   `json:"oddsPerYear"`
	SharesValid  uint64    `json:"sharesValid"`
	SharesStale  uint64    `json:"sharesStale"`
	Best         BestShare `json:"best"`
}

type Summary struct {
	Chains          map[string]ChainSummary `json:"chains"`
	Order           []string                `json:"order"`
	Node            NodeSummary             `json:"node"`
	StratumOK       bool                    `json:"stratumOK"`
	StratumPort     int                     `json:"stratumPort"`
	PayoutMode      string                  `json:"payoutMode"`
	PayoutAddresses []PayoutTarget          `json:"payoutAddresses"`
	WorkerHint      string                  `json:"workerHint"`
	Hashrate        float64                 `json:"hashrate"`
	HashrateErr     float64                 `json:"hashrateErr"`
	Uptime          int64                   `json:"uptimeSeconds"`
}

// BestShare is the luckiest share ever submitted, kept permanently. A solo
// rig may never find a block, so a page built around blocks found is a page
// of zeroes; the closest you have come is always a real number.
type BestShare struct {
	Difficulty float64   `json:"difficulty"`
	LuckPct    float64   `json:"luckPct"` // percent of the network target
	Worker     string    `json:"worker"`
	At         time.Time `json:"at"`
}

type store struct {
	History map[string][]Sample  `json:"history"`
	Blocks  []Block              `json:"blocks"`
	Best    map[string]BestShare `json:"best"`
	// Bumped when a stored field's MEANING changes, not its shape.
	Version int `json:"version"`
}

const storeVersion = 1

// ── stratum stats, as the stratum serves them ──────────────────────────────

type statsAccount struct {
	Account     string   `json:"account"`
	Accepted    uint64   `json:"accepted"`
	Rejected    uint64   `json:"rejected"`
	Hashrate    *float64 `json:"hashrate"`
	HashrateErr *float64 `json:"hashrateErr"`
}

type statsWorker struct {
	Worker      string   `json:"worker"`
	Account     string   `json:"account"`
	Rig         string   `json:"rig"`
	Accepted    uint64   `json:"accepted"`
	Rejected    uint64   `json:"rejected"`
	Hashrate    *float64 `json:"hashrate"`
	HashrateErr *float64 `json:"hashrateErr"`
	LastShareAt *int64   `json:"lastShareAt"`
}

type statsConnected struct {
	Worker     string  `json:"worker"`
	Difficulty float64 `json:"difficulty"`
}

type statsShare struct {
	T        int64   `json:"t"`
	Achieved float64 `json:"achieved"`
	Worker   string  `json:"worker"`
}

type statsBlock struct {
	Chain   string `json:"chain"`
	Height  uint64 `json:"height"`
	Hash    string `json:"hash"`
	Address string `json:"address"`
	Worker  string `json:"worker"`
	FoundAt int64  `json:"foundAt"`
}

type PayoutTarget struct {
	Key       string `json:"key"`
	Kind      string `json:"kind"`
	Address   string `json:"address"`
	IsDefault bool   `json:"isDefault"`
}

type stratumStats struct {
	OK              bool             `json:"ok"`
	Uptime          int64            `json:"uptimeSeconds"`
	PayoutMode      string           `json:"payoutMode"`
	WorkerAccount   string           `json:"workerAccount"`
	PayoutAddresses []PayoutTarget   `json:"payoutAddresses"`
	Accounts        []statsAccount   `json:"accounts"`
	Workers         []statsWorker    `json:"workers"`
	Connected       []statsConnected `json:"connected"`
	Blocks          []statsBlock     `json:"blocks"`
	Shares          []statsShare     `json:"shares"`
	// In share-difficulty units, measured against the very target the shares
	// were tested on. SHA-256d share difficulty and the node's `difficulty`
	// share one difficulty-1 (0xffff<<208), so the RPC figure is a valid
	// fallback here -- unlike scrypt, where it is off by 2^16.
	NetDiff *float64 `json:"networkDifficulty"`
}

// ── collector ──────────────────────────────────────────────────────────────

type collector struct {
	mu      sync.RWMutex
	st      store
	stats   *stratumStats
	chain   ChainSummary
	dataDir string
	stratum string
	rpcURL  string
	cookie  string
	port    int
	saving  sync.Mutex // one save at a time; two concurrent saves truncated a file once
	// First failure of the current run of node RPC failures; zero while the
	// node answers. Touched only by the poll goroutine.
	nodeFailSince time.Time
}

func newCollector(dataDir, stratum, rpcURL, cookie string, port int) *collector {
	c := &collector{dataDir: dataDir, stratum: stratum, rpcURL: rpcURL, cookie: cookie, port: port}
	c.st.History = map[string][]Sample{}
	c.st.Best = map[string]BestShare{}
	c.st.Version = storeVersion
	c.load()
	return c
}

func (c *collector) path() string { return filepath.Join(c.dataDir, "stats.json") }

func (c *collector) load() {
	b, err := os.ReadFile(c.path())
	if err != nil {
		return
	}
	var s store
	if err := json.Unmarshal(b, &s); err != nil {
		log.Printf("stats.json unreadable, starting fresh: %v", err)
		return
	}
	if s.History == nil {
		s.History = map[string][]Sample{}
	}
	if s.Best == nil {
		s.Best = map[string]BestShare{}
	}
	if s.Version < storeVersion {
		s.Best = map[string]BestShare{}
		s.Version = storeVersion
	}
	c.st = s
	log.Printf("loaded %d blocks, %d history samples", len(s.Blocks), len(s.History[chainName]))
}

// save writes atomically through a uniquely named temp file.
func (c *collector) save() {
	c.saving.Lock()
	defer c.saving.Unlock()
	c.mu.RLock()
	b, err := json.Marshal(c.st)
	c.mu.RUnlock()
	if err != nil {
		log.Printf("save: %v", err)
		return
	}
	if err := os.MkdirAll(c.dataDir, 0o755); err != nil {
		log.Printf("save: %v", err)
		return
	}
	tmp := fmt.Sprintf("%s.%d.tmp", c.path(), os.Getpid())
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		log.Printf("save: %v", err)
		return
	}
	if err := os.Rename(tmp, c.path()); err != nil {
		log.Printf("save: %v", err)
	}
}

func getJSON(url string, out interface{}) error {
	client := http.Client{Timeout: 10 * time.Second}
	r, err := client.Get(url)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("%s: %d", url, r.StatusCode)
	}
	return json.NewDecoder(r.Body).Decode(out)
}

// rpcCall authenticates with the node's cookie file, read FRESH each time:
// the node rewrites it on every start.
func (c *collector) rpcCall(method string, params []interface{}) (json.RawMessage, error) {
	cookie, err := os.ReadFile(c.cookie)
	if err != nil {
		return nil, fmt.Errorf("cookie: %w", err)
	}
	if params == nil {
		params = []interface{}{}
	}
	body, _ := json.Marshal(map[string]interface{}{
		"jsonrpc": "1.0", "id": "dash", "method": method, "params": params,
	})
	req, err := http.NewRequest("POST", c.rpcURL, strings.NewReader(string(body)))
	if err != nil {
		return nil, err
	}
	parts := strings.SplitN(strings.TrimSpace(string(cookie)), ":", 2)
	if len(parts) != 2 {
		return nil, fmt.Errorf("malformed cookie file")
	}
	req.SetBasicAuth(parts[0], parts[1])
	req.Header.Set("content-type", "application/json")
	client := http.Client{Timeout: 15 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var out struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("%s: HTTP %d", method, res.StatusCode)
	}
	if out.Error != nil {
		return nil, fmt.Errorf("%s: %s", method, out.Error.Message)
	}
	return out.Result, nil
}

func (c *collector) chainFacts() (ChainSummary, error) {
	var cs ChainSummary
	raw, err := c.rpcCall("getblockchaininfo", nil)
	if err != nil {
		return cs, err
	}
	var info struct {
		Blocks               uint64  `json:"blocks"`
		Headers              uint64  `json:"headers"`
		Difficulty           float64 `json:"difficulty"`
		InitialBlockDownload *bool   `json:"initialblockdownload"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return cs, err
	}
	cs.Difficulty = info.Difficulty
	cs.BlockReward = subsidyBCH(info.Blocks + 1)
	cs.Node = NodeSummary{
		Reachable: true,
		Height:    info.Blocks,
		Tip:       info.Headers,
		Behind:    int64(info.Headers) - int64(info.Blocks),
		// A missing field means we cannot vouch for it: not synced.
		Synced: info.InitialBlockDownload != nil && !*info.InitialBlockDownload,
	}
	if raw, err := c.rpcCall("getnetworkhashps", nil); err == nil {
		var h float64
		if json.Unmarshal(raw, &h) == nil {
			cs.NetHashrate = h
		}
	}
	return cs, nil
}

func (c *collector) poll() {
	var s stratumStats
	err := getJSON(strings.TrimRight(c.stratum, "/")+"/stats", &s)

	c.mu.Lock()
	if err != nil {
		log.Printf("stratum: %v", err)
		c.stats = nil
	} else {
		c.stats = &s
	}
	c.mu.Unlock()

	var hs, hsErr float64
	var valid, stale uint64
	if err == nil {
		for _, a := range s.Accounts {
			if a.Hashrate != nil {
				hs += *a.Hashrate
			}
			if a.HashrateErr != nil && *a.HashrateErr > hsErr {
				hsErr = *a.HashrateErr
			}
			valid += a.Accepted
			stale += a.Rejected
		}
	}

	now := time.Now()
	cs, ferr := c.chainFacts()
	if ferr != nil {
		log.Printf("node rpc: %v", ferr)
		if c.nodeFailSince.IsZero() {
			c.nodeFailSince = now
		}
		c.mu.RLock()
		prev := c.chain
		c.mu.RUnlock()
		if prev.Node.Reachable && now.Sub(c.nodeFailSince) < nodeGrace {
			// Within the grace period: keep the last good chain facts so the
			// odds and network figures do not blink to zero either.
			cs = ChainSummary{
				Difficulty:  prev.Difficulty,
				NetHashrate: prev.NetHashrate,
				BlockReward: prev.BlockReward,
				Node:        prev.Node,
			}
			cs.Node.Error = ferr.Error()
		} else {
			cs.Node = NodeSummary{Reachable: false, Error: ferr.Error()}
		}
	} else {
		c.nodeFailSince = time.Time{}
	}
	cs.Node.Checked = true
	cs.BlockSeconds = blockSeconds
	cs.Hashrate, cs.HashrateErr = hs, hsErr
	cs.SharesValid, cs.SharesStale = valid, stale
	if hs > 0 && cs.NetHashrate > 0 {
		perDay := (86400 / blockSeconds) * (hs / cs.NetHashrate)
		if perDay > 0 {
			cs.ExpectedDays = 1 / perDay
			cs.OddsPerYear = 1 - math.Exp(-365.25*perDay)
		}
	}

	c.mu.Lock()
	for _, b := range c.st.Blocks {
		if !b.Orphaned {
			cs.BlocksFound++
		}
	}
	rej := 0.0
	if valid+stale > 0 {
		rej = 100 * float64(stale) / float64(valid+stale)
	}
	h := append(c.st.History[chainName], Sample{T: now.UnixMilli(), H: hs, R: rej})
	cut := now.Add(-7 * 24 * time.Hour).UnixMilli()
	kept := h[:0]
	for _, smp := range h {
		if smp.T >= cut {
			kept = append(kept, smp)
		}
	}
	c.st.History[chainName] = kept
	c.mu.Unlock()

	if err == nil {
		c.mergeBlocks(s.Blocks)
		c.recordBest(&s, cs.Difficulty)
	}
	c.refreshConfirmations()

	c.mu.Lock()
	cs.Best = c.st.Best[chainName]
	c.chain = cs
	c.mu.Unlock()
}

func (c *collector) mergeBlocks(found []statsBlock) {
	c.mu.Lock()
	defer c.mu.Unlock()
	seen := map[uint64]bool{}
	for _, b := range c.st.Blocks {
		seen[b.Height] = true
	}
	for _, b := range found {
		if seen[b.Height] {
			continue
		}
		c.st.Blocks = append(c.st.Blocks, Block{
			Chain: chainName, Height: b.Height, Hash: b.Hash, Worker: b.Worker,
			Address: b.Address, FoundAt: time.UnixMilli(b.FoundAt),
			Reward: subsidyBCH(b.Height),
		})
		log.Printf("recorded block %d found by %s", b.Height, b.Worker)
	}
	sort.Slice(c.st.Blocks, func(i, j int) bool {
		return c.st.Blocks[i].FoundAt.After(c.st.Blocks[j].FoundAt)
	})
}

// recordBest keeps the luckiest share ever seen. The stratum's buffer is
// bounded and resets on restart, so this is where "ever" actually lives.
func (c *collector) recordBest(s *stratumStats, rpcDiff float64) {
	netDiff := rpcDiff
	if s.NetDiff != nil && *s.NetDiff > 0 {
		netDiff = *s.NetDiff
	}
	if netDiff <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	cur := c.st.Best[chainName]
	for _, sh := range s.Shares {
		luck := 100 * sh.Achieved / netDiff
		if luck > cur.LuckPct {
			cur = BestShare{Difficulty: sh.Achieved, LuckPct: luck, Worker: sh.Worker, At: time.UnixMilli(sh.T)}
		}
	}
	if cur.LuckPct > 0 {
		c.st.Best[chainName] = cur
	}
}

// refreshConfirmations asks the node how deep our blocks are, by OUR hash.
func (c *collector) refreshConfirmations() {
	c.mu.RLock()
	blocks := make([]Block, len(c.st.Blocks))
	copy(blocks, c.st.Blocks)
	c.mu.RUnlock()

	for i := range blocks {
		if blocks[i].Mature || blocks[i].Orphaned || blocks[i].Hash == "" {
			continue
		}
		raw, err := c.rpcCall("getblock", []interface{}{blocks[i].Hash, 1})
		if err != nil {
			continue // not evidence of anything
		}
		var blk struct {
			Confirmations int64 `json:"confirmations"`
		}
		if json.Unmarshal(raw, &blk) != nil {
			continue
		}
		blocks[i].Confirmations = blk.Confirmations
		blocks[i].Mature = blk.Confirmations >= 100
		blocks[i].Orphaned = blk.Confirmations == -1
	}

	c.mu.Lock()
	// Merge by height so a block recorded during the lookups is not dropped.
	byHeight := map[uint64]Block{}
	for _, b := range blocks {
		byHeight[b.Height] = b
	}
	for i, b := range c.st.Blocks {
		if u, ok := byHeight[b.Height]; ok {
			c.st.Blocks[i] = u
		}
	}
	c.mu.Unlock()
}

func (c *collector) run() {
	tick := time.NewTicker(30 * time.Second)
	saveTick := time.NewTicker(2 * time.Minute)
	c.poll()
	for {
		select {
		case <-tick.C:
			c.poll()
		case <-saveTick.C:
			c.save()
		}
	}
}

// ── HTTP ───────────────────────────────────────────────────────────────────

func writeJSON(w http.ResponseWriter, v interface{}) {
	w.Header().Set("content-type", "application/json")
	w.Header().Set("cache-control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func rangeMillis(r string) int64 {
	switch r {
	case "1h":
		return 3600e3
	case "7d":
		return 7 * 86400e3
	default:
		return 86400e3
	}
}

func (c *collector) handleSummary(w http.ResponseWriter, r *http.Request) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	s := Summary{
		Chains:      map[string]ChainSummary{chainName: c.chain},
		Order:       chainOrder,
		Node:        c.chain.Node,
		StratumOK:   c.stats != nil,
		StratumPort: c.port,
		Hashrate:    c.chain.Hashrate,
		HashrateErr: c.chain.HashrateErr,
	}
	if c.stats != nil {
		s.PayoutMode = c.stats.PayoutMode
		s.PayoutAddresses = c.stats.PayoutAddresses
		s.Uptime = c.stats.Uptime
		if len(c.stats.Accounts) > 0 {
			s.WorkerHint = c.stats.Accounts[0].Account + ".rig1"
		} else if c.stats.WorkerAccount != "" {
			s.WorkerHint = c.stats.WorkerAccount + ".rig1"
		}
	}
	writeJSON(w, s)
}

func (c *collector) handleWorkers(w http.ResponseWriter, r *http.Request) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := []Worker{}
	if c.stats == nil {
		writeJSON(w, out)
		return
	}
	diff := map[string]float64{}
	for _, cn := range c.stats.Connected {
		diff[cn.Worker] = cn.Difficulty
	}
	for _, sw := range c.stats.Workers {
		wk := Worker{
			WorkerName: sw.Worker, Account: sw.Account, Rig: sw.Rig,
			SharesValid: sw.Accepted, SharesStale: sw.Rejected,
			Difficulty: diff[sw.Worker], Status: "offline",
		}
		if sw.Hashrate != nil {
			wk.Hashrate = *sw.Hashrate
		}
		if sw.HashrateErr != nil {
			wk.HashrateErr = *sw.HashrateErr
		}
		if sw.LastShareAt != nil {
			wk.LastShareAt = time.UnixMilli(*sw.LastShareAt)
			if time.Since(wk.LastShareAt) < 10*time.Minute {
				wk.Status = "active"
			}
		}
		out = append(out, wk)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].WorkerName < out[j].WorkerName })
	writeJSON(w, out)
}

func (c *collector) handleBlocks(w http.ResponseWriter, r *http.Request) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := c.st.Blocks
	if out == nil {
		out = []Block{}
	}
	writeJSON(w, out)
}

func (c *collector) handleHistory(w http.ResponseWriter, r *http.Request) {
	cut := time.Now().UnixMilli() - rangeMillis(r.URL.Query().Get("range"))
	c.mu.RLock()
	defer c.mu.RUnlock()
	rows := [][3]float64{}
	for _, s := range c.st.History[chainName] {
		if s.T >= cut {
			rows = append(rows, [3]float64{float64(s.T), s.H, s.R})
		}
	}
	writeJSON(w, map[string][][3]float64{chainName: rows})
}

func (c *collector) handleShares(w http.ResponseWriter, r *http.Request) {
	cut := time.Now().UnixMilli() - rangeMillis(r.URL.Query().Get("range"))
	c.mu.RLock()
	defer c.mu.RUnlock()
	rows := []map[string]interface{}{}
	if c.stats != nil {
		netDiff := c.chain.Difficulty
		if c.stats.NetDiff != nil && *c.stats.NetDiff > 0 {
			netDiff = *c.stats.NetDiff
		}
		for _, sh := range c.stats.Shares {
			if sh.T < cut {
				continue
			}
			rows = append(rows, map[string]interface{}{
				"t": sh.T, "diff": sh.Achieved, "threshold": netDiff,
				"isBlock": netDiff > 0 && sh.Achieved >= netDiff, "worker": sh.Worker,
			})
		}
	}
	writeJSON(w, map[string][]map[string]interface{}{chainName: rows})
}

func (c *collector) handleCSV(w http.ResponseWriter, r *http.Request) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	w.Header().Set("content-type", "text/csv")
	w.Header().Set("content-disposition", `attachment; filename="blocks.csv"`)
	fmt.Fprintln(w, "height,hash,worker,address,foundAt,subsidy,confirmations,mature,orphaned")
	for _, b := range c.st.Blocks {
		fmt.Fprintf(w, "%d,%s,%s,%s,%s,%g,%d,%t,%t\n",
			b.Height, b.Hash, b.Worker, b.Address,
			b.FoundAt.UTC().Format(time.RFC3339), b.Reward,
			b.Confirmations, b.Mature, b.Orphaned)
	}
}

const version = "bch-dashboard"

const usage = `bch-dashboard — collector and JSON API for the solo Bitcoin Cash mining dashboard.

Configured entirely by environment, because that is how StartOS starts it:

  DASH_ADDR           listen address            (default :8080)
  DASH_ASSETS         directory holding index.html and fonts
  DASH_DATA           directory for stats.json
  DASH_STRATUM        stratum stats API base url
  DASH_STRATUM_PORT   stratum port to report to miners
  DASH_RPC            node RPC url              DASH_COOKIE   path to its .cookie

Takes no flags other than --help and --version.
`

func main() {
	// Answer --help and --version and EXIT: the Docker build runs --help as a
	// smoke test, and a binary that falls through to ListenAndServe hangs it.
	for _, a := range os.Args[1:] {
		switch a {
		case "-h", "--help", "help":
			fmt.Print(usage)
			return
		case "-v", "--version", "version":
			fmt.Println(version)
			return
		default:
			fmt.Fprintf(os.Stderr, "unknown argument %q\n\n%s", a, usage)
			os.Exit(2)
		}
	}

	addr := env("DASH_ADDR", ":8080")
	assets := env("DASH_ASSETS", "/opt/dashboard")
	data := env("DASH_DATA", "/data/dashboard")
	stratum := env("DASH_STRATUM", "http://127.0.0.1:3334")
	port, _ := strconv.Atoi(env("DASH_STRATUM_PORT", "4444"))
	rpcURL := env("DASH_RPC", "")
	cookie := env("DASH_COOKIE", "")
	if rpcURL == "" || cookie == "" {
		log.Printf("node rpc not configured; the node panel will show as unreachable")
	}

	c := newCollector(data, stratum, rpcURL, cookie, port)
	go c.run()

	mux := http.NewServeMux()
	mux.HandleFunc("/dash/summary", c.handleSummary)
	mux.HandleFunc("/dash/workers", c.handleWorkers)
	mux.HandleFunc("/dash/blocks", c.handleBlocks)
	mux.HandleFunc("/dash/history", c.handleHistory)
	mux.HandleFunc("/dash/shares", c.handleShares)
	mux.HandleFunc("/dash/export.csv", c.handleCSV)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.Handle("/", http.FileServer(http.Dir(assets)))

	log.Printf("dashboard on %s, assets %s, stratum %s", addr, assets, stratum)
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
