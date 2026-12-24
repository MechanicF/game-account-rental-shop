// 游戏账号租赁店铺 - 后端服务（Go 版，API/数据与 Node 版 server.js 完全兼容）
// 启动：./shop （端口默认 3000，可用环境变量 PORT/HOST 修改）
// 数据保存在二进制同目录 data/db.json，备份只需复制这个文件
// 前端 public/ 通过 go:embed 嵌入，单二进制部署。
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"math"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/scrypt"
)

//go:embed public
var publicFS embed.FS

// 三角洲游戏数据（delta-force-core）兜底副本；运行时优先读 data/df.json（每日定时更新）
//
//go:embed data/df.json
var dfEmbed []byte

var (
	dfMu    sync.Mutex
	dfCache Obj
	dfMtime time.Time
)

// dfData 返回游戏数据：data/df.json 存在且 mtime 变化时重载，否则用内嵌兜底
func dfData() Obj {
	dfMu.Lock()
	defer dfMu.Unlock()
	f := filepath.Join(baseDir, "data", "df.json")
	if st, err := os.Stat(f); err == nil && (dfCache == nil || !st.ModTime().Equal(dfMtime)) {
		if b, err := os.ReadFile(f); err == nil {
			var o Obj
			if json.Unmarshal(b, &o) == nil && o["operators"] != nil {
				dfCache, dfMtime = o, st.ModTime()
			}
		}
	}
	if dfCache == nil {
		var o Obj
		_ = json.Unmarshal(dfEmbed, &o)
		dfCache = o
	}
	out := Obj{"ok": true}
	for k, v := range dfCache {
		out[k] = v
	}
	return out
}

type Obj = map[string]any

var (
	port     = envInt("PORT", 3000)
	host     = envOr("HOST", "0.0.0.0")
	baseDir  = exeDir()
	dataFile = filepath.Join(baseDir, "data", "db.json")
)

var mimeTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png":  "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
func envInt(k string, d int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil {
		return n
	}
	return d
}
func exeDir() string {
	if exe, err := os.Executable(); err == nil {
		return filepath.Dir(exe)
	}
	wd, _ := os.Getwd()
	return wd
}

/* ---------------- JS 语义小工具（db 用通用 JSON map 保真兼容） ---------------- */
func asObj(v any) Obj {
	if o, ok := v.(Obj); ok {
		return o
	}
	return nil
}
func asArr(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return nil
}
func jsStr(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}
func jsTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	default:
		return true
	}
}
func jsNum(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f
	case bool:
		if x {
			return 1
		}
	}
	return 0
}
func cleanStr(v any, max int) string {
	s := strings.TrimSpace(jsStr(v))
	if utf8.RuneCountInString(s) > max {
		s = string([]rune(s)[:max])
	}
	return s
}
func nowMs() int64 { return time.Now().UnixMilli() }

/* ---------------- 数据层（JSON 文件） ---------------- */
var (
	mu        sync.RWMutex // 保护 db / sessions / 限流表；读请求走读锁并行，WebDAV 网络调用期间临时释放写锁
	db        Obj
	dbVersion int64 // 每次成功落盘 +1；WebDAV 恢复下载前后比对，防并发操作被旧备份覆盖（DS P1-5）
)

// lockGuard 跟踪 handler 当前持锁状态：临时释放后 panic，defer 不会对未持有锁解锁（DS P0-1）
type lockGuard struct {
	held bool
	read bool
}

func (g *lockGuard) lockWrite() {
	if !g.held {
		mu.Lock()
		g.held, g.read = true, false
	}
}
func (g *lockGuard) unlock() {
	if g.held {
		if g.read {
			mu.RUnlock()
		} else {
			mu.Unlock()
		}
		g.held = false
	}
}

func defaultDB() Obj {
	// 首次启动内置一条示例商品，可登录后台删除
	return Obj{
		"products": []any{Obj{
			"id": "0001", "name": "云边的兔", "image": "", "status": "on", "createdAt": float64(nowMs()),
			"fields": Obj{
				"level": "60", "rank": "三角洲巅峰8", "kd": "2.8/1", "coins": "249M",
				"armor": "6", "helm": "10", "aw": "146", "stamina": "满", "load": "满", "insurance": "9格",
				"skins":  "水墨，黑狼，天际线，暗星，坠星者，北极星，重塑",
				"region": "V", "pwd": "", "rent": "", "contactTime": "白天", "realname": "是", "phone": "",
			},
		}},
		"pending":  []any{},
		"settings": Obj{"storeName": "游戏账号租赁", "contact": "", "copyTemplate": "编号：{id}（{name}）", "nextId": float64(2)},
		"admin":    nil, // null = 未修改过密码，默认账号 admin / 密码 admin123
	}
}

func marshalJSON(v any, indent bool) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if indent {
		enc.SetIndent("", "  ")
	}
	_ = enc.Encode(v)
	return bytes.TrimRight(buf.Bytes(), "\n")
}

func writeDB() error {
	dir := filepath.Dir(dataFile)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := dataFile + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(marshalJSON(db, true)); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil { // fsync 后再 rename，防断电丢数据（DS P2-3）
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, dataFile); err != nil { // 原子写入，避免写一半损坏
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

// saveDB 落盘并返回错误；写接口必须检查，失败不假成功（DS P0-2）
func saveDB() error {
	if err := writeDB(); err != nil {
		fmt.Fprintln(os.Stderr, "[shop] 保存数据失败:", err)
		return err
	}
	dbVersion++
	return nil
}
func saveOr500(w http.ResponseWriter, r *http.Request) bool {
	if err := saveDB(); err != nil {
		sendJSON(w, r, 500, Obj{"ok": false, "msg": "保存失败，请稍后重试"})
		return false
	}
	return true
}

func genAdminPath() string {
	const chars = "abcdefghjkmnpqrstuvwxyz23456789"
	var b strings.Builder
	b.WriteString("admin_")
	for i := 0; i < 6; i++ {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(chars))))
		b.WriteByte(chars[n.Int64()])
	}
	return b.String()
}

// settings/pendingList 只读不回写 db（读锁下写 map 会崩，DS P1-1）；缺失字段由 initDB 补齐
func settings() Obj {
	if s := asObj(db["settings"]); s != nil {
		return s
	}
	return Obj{}
}
func products() []any { return asArr(db["products"]) }
func pendingList() []any {
	if p := asArr(db["pending"]); p != nil {
		return p
	}
	return []any{}
}
func adminObj() Obj { return asObj(db["admin"]) }

func initDB() {
	raw, err := os.ReadFile(dataFile)
	if err != nil {
		db = defaultDB()
		_ = writeDB()
		fmt.Println("[shop] 首次启动，已初始化数据文件:", dataFile)
	} else {
		var parsed Obj
		if json.Unmarshal(raw, &parsed) != nil || parsed == nil {
			fmt.Fprintln(os.Stderr, "[shop] 数据文件损坏，已重建（旧文件保留为 db.json.bak）")
			_ = os.WriteFile(dataFile+".bak", raw, 0o600)
			db = defaultDB()
			_ = writeDB()
		} else {
			db = parsed
		}
	}
	changed := false
	if asObj(db["settings"]) == nil {
		db["settings"] = Obj{"storeName": "游戏账号租赁", "contact": "", "copyTemplate": "编号：{id}（{name}）"}
		changed = true
	}
	if asArr(db["products"]) == nil {
		db["products"] = []any{}
		changed = true
	}
	if asArr(db["pending"]) == nil {
		db["pending"] = []any{}
		changed = true
	}
	if settings()["adminPath"] == nil || settings()["adminPath"] == "" {
		settings()["adminPath"] = genAdminPath()
		changed = true
		fmt.Println("[shop] 已生成后台入口路径: /" + jsStr(settings()["adminPath"]))
	}
	if changed {
		_ = writeDB()
	}
}

/* ---------------- 数据备份（脱敏） ---------------- */
func sanitizedSettings(src Obj) Obj {
	out := Obj{}
	for k, v := range src {
		out[k] = v
	}
	out["hasRelinkApiKey"] = jsStr(out["relinkApiKey"]) != ""
	delete(out, "relinkApiKey") // Relink API Key 脱敏：导出/快照/后台状态均不回传明文
	if wd := asObj(out["webdav"]); wd != nil {
		cp := Obj{}
		for k, v := range wd {
			cp[k] = v
		}
		cp["hasPassword"] = jsStr(cp["password"]) != ""
		delete(cp, "password")
		out["webdav"] = cp
	}
	return out
}
func exportPayload() Obj {
	prods := products()
	if prods == nil {
		prods = []any{}
	}
	pend := asArr(db["pending"])
	if pend == nil {
		pend = []any{}
	}
	return Obj{
		"ok": true, "app": "shop",
		"exportedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		"settings":   sanitizedSettings(settings()),
		"products":   prods, "pending": pend,
	}
}
func writeSnapshot(file string) error {
	if err := os.WriteFile(file, marshalJSON(exportPayload(), true), 0o600); err != nil {
		return err
	}
	_ = os.Chmod(file, 0o600)
	return nil
}
func backupDir() string { return filepath.Join(baseDir, "data", "backups") }
func listBackupNames() []string {
	ents, err := os.ReadDir(backupDir())
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range ents {
		if strings.HasSuffix(e.Name(), ".json") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	return names
}

var reDailyBackup = regexp.MustCompile(`^db-\d{8}\.json$`)

// backupDB 调用方须持有 mu（init 阶段除外）。新建快照后异步触发 WebDAV 同步。
func backupDB(force bool) (string, error) {
	before := strings.Join(listBackupNames(), "|")
	r, err := backupDBInner(force)
	after := strings.Join(listBackupNames(), "|")
	if err == nil && r != "" && after != before {
		scheduleWebdavSync()
	}
	return r, err
}
func backupDBInner(force bool) (string, error) {
	dir := backupDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, "[shop] 备份失败:", err)
		return "", err
	}
	d := time.Now()
	stamp := d.Format("20060102")
	if !force {
		daily := "db-" + stamp + ".json"
		if _, err := os.Stat(filepath.Join(dir, daily)); err == nil {
			return daily, nil
		}
		if err := writeSnapshot(filepath.Join(dir, daily)); err != nil {
			fmt.Fprintln(os.Stderr, "[shop] 备份失败:", err)
			return "", err
		}
		files := []string{}
		for _, f := range listBackupNames() {
			if reDailyBackup.MatchString(f) { // 只轮换每日备份，手动快照不动（DS P1-4）
				files = append(files, f)
			}
		}
		for len(files) > 14 {
			_ = os.Remove(filepath.Join(dir, files[0]))
			files = files[1:]
		}
		fmt.Println("[shop] 每日自动备份:", daily)
		return daily, nil
	}
	manual := "db-manual-" + stamp + "-" + d.Format("150405") + "-" + fmt.Sprintf("%03d", d.Nanosecond()/1e6) + ".json"
	if err := writeSnapshot(filepath.Join(dir, manual)); err != nil {
		fmt.Fprintln(os.Stderr, "[shop] 备份失败:", err)
		return "", err
	}
	fmt.Println("[shop] 手动快照:", manual)
	return manual, nil
}

/* ---------------- 会话与密码 ---------------- */
type session struct{ exp int64 }

var sessions = map[string]*session{}

const sessionTTL = 3 * 24 * 3600 * 1000 // 3 天（毫秒）

// scrypt 参数与 Node crypto.scrypt 默认一致（N=16384,r=8,p=1,keylen=64），老哈希可验
func hashPassword(pw, salt string) ([]byte, error) {
	return scrypt.Key([]byte(pw), []byte(salt), 16384, 8, 1, 64)
}

// verifyAdminSnapshot 对锁内取出的 admin 快照验密，可在锁外跑 scrypt（DS P1-2）
func verifyAdminSnapshot(adm Obj, username, password string) bool {
	if adm == nil {
		return strings.TrimSpace(username) == "admin" && password == "admin123"
	}
	if strings.TrimSpace(username) != jsStr(adm["username"]) {
		return false
	}
	h, err := hashPassword(password, jsStr(adm["salt"]))
	if err != nil {
		return false
	}
	stored, err := hex.DecodeString(jsStr(adm["hash"]))
	if err != nil || len(h) != len(stored) {
		return false
	}
	return subtle.ConstantTimeCompare(h, stored) == 1
}
func adminSnapshot() Obj {
	adm := adminObj()
	if adm == nil {
		return nil
	}
	cp := Obj{}
	for k, v := range adm {
		cp[k] = v
	}
	return cp
}
func authed(r *http.Request) bool {
	c, err := r.Cookie("shop_session")
	if err != nil || c.Value == "" {
		return false
	}
	s := sessions[c.Value]
	return s != nil && s.exp >= nowMs()
}

/* ---------------- 响应工具 ---------------- */
func etagFor(buf []byte) string {
	h := sha1.Sum(buf)
	return `"` + hex.EncodeToString(h[:])[:16] + `"`
}
func wantsGzip(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
}
func securityHeaders(h http.Header) {
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "SAMEORIGIN")
	h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
	h.Set("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'")
}
func gzipBytes(buf []byte) []byte {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write(buf)
	_ = w.Close()
	return b.Bytes()
}

type staticEntry struct {
	buf  []byte
	etag string
	gz   []byte
}

var staticCache = map[string]*staticEntry{}

// 启动时预热静态缓存（内容/ETag/gzip），请求期只读，避免并发写 map
func init() {
	_ = fs.WalkDir(publicFS, "public", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		buf, err := publicFS.ReadFile(p)
		if err != nil {
			return nil
		}
		e := &staticEntry{buf: buf, etag: etagFor(buf)}
		if len(buf) > 1024 {
			e.gz = gzipBytes(buf)
		}
		staticCache[strings.TrimPrefix(p, "public/")] = e
		return nil
	})
}

func sendBuffer(w http.ResponseWriter, r *http.Request, buf []byte, contentType, cacheControl string, pre *staticEntry) {
	etag := etagFor(buf)
	if pre != nil && pre.etag != "" {
		etag = pre.etag
	}
	h := w.Header()
	if r.Method == "GET" && r.Header.Get("If-None-Match") == etag {
		h.Set("ETag", etag)
		h.Set("Cache-Control", cacheControl)
		securityHeaders(h)
		w.WriteHeader(304)
		return
	}
	isText := strings.HasPrefix(contentType, "text/") ||
		strings.HasPrefix(contentType, "application/json") ||
		strings.HasPrefix(contentType, "application/javascript")
	out := buf
	h.Set("Content-Type", contentType)
	h.Set("ETag", etag)
	h.Set("Cache-Control", cacheControl)
	h.Set("Vary", "Accept-Encoding")
	securityHeaders(h)
	if isText && len(buf) > 1024 && wantsGzip(r) {
		if pre != nil && pre.gz != nil {
			out = pre.gz
		} else {
			out = gzipBytes(buf)
		}
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.Itoa(len(out)))
	w.WriteHeader(200)
	if r.Method == "HEAD" {
		return
	}
	_, _ = w.Write(out)
}

func sendJSON(w http.ResponseWriter, r *http.Request, status int, obj any) {
	body := marshalJSON(obj, false)
	etag := etagFor(body)
	isPrivate := strings.HasPrefix(r.URL.Path, "/api/admin/") || status >= 400
	cc := "public, max-age=0, must-revalidate"
	if isPrivate {
		cc = "no-store"
	}
	h := w.Header()
	if r.Method == "GET" && r.Header.Get("If-None-Match") == etag {
		h.Set("ETag", etag)
		h.Set("Cache-Control", cc)
		securityHeaders(h)
		w.WriteHeader(304)
		return
	}
	out := body
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("ETag", etag)
	h.Set("Cache-Control", cc)
	h.Set("Vary", "Accept-Encoding")
	securityHeaders(h)
	if len(body) > 1024 && wantsGzip(r) {
		out = gzipBytes(body)
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.Itoa(len(out)))
	w.WriteHeader(status)
	_, _ = w.Write(out)
}

var errTooLarge = fmt.Errorf("请求过大")

func readBody(r *http.Request) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, 8*1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(b) > 8*1024*1024 {
		return nil, errTooLarge
	}
	return b, nil
}
func readJSONBody(r *http.Request) (Obj, bool) {
	b, err := readBody(r)
	if err != nil {
		return nil, false
	}
	if len(bytes.TrimSpace(b)) == 0 {
		b = []byte("{}")
	}
	var o Obj
	if json.Unmarshal(b, &o) != nil {
		return nil, false
	}
	if o == nil {
		o = Obj{}
	}
	return o, true
}

func isSecureReq(r *http.Request) bool {
	return r.TLS != nil || (proxyTrusted(r) && r.Header.Get("X-Forwarded-Proto") == "https")
}
func setSession(w http.ResponseWriter, r *http.Request, token string) {
	c := "shop_session=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + strconv.Itoa(sessionTTL/1000)
	if isSecureReq(r) {
		c += "; Secure"
	}
	w.Header().Set("Set-Cookie", c)
}
func clearSession(w http.ResponseWriter, r *http.Request) {
	c := "shop_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0"
	if isSecureReq(r) {
		c += "; Secure"
	}
	w.Header().Set("Set-Cookie", c)
}

/* ---------------- 客户端 IP / 限流 ---------------- */
var (
	trustProxyMode = strings.ToLower(envOr("TRUST_PROXY", "auto"))
	trustProxyHops = clampInt(envInt("TRUST_PROXY_HOPS", 1), 1, 16)
)

func clampInt(n, lo, hi int) int {
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
	}
	return n
}
func remoteIP(r *http.Request) string {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return ip
}
func isTrustedProxyPeer(remote string) bool {
	a := strings.TrimPrefix(remote, "::ffff:")
	ip := net.ParseIP(a)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() {
		return true
	}
	// fc00::/7 已含在 IsPrivate；fe80::/10 含在 IsLinkLocalUnicast
	return false
}
func proxyTrusted(r *http.Request) bool {
	switch trustProxyMode {
	case "1", "true":
		return true
	case "0", "false":
		return false
	}
	return isTrustedProxyPeer(remoteIP(r))
}

var reIPChars = regexp.MustCompile(`^[0-9a-fA-F:.]{2,45}$`)

func clientIP(r *http.Request) string {
	remote := remoteIP(r)
	if remote == "" {
		remote = "unknown"
	}
	if !proxyTrusted(r) {
		return remote
	}
	xff := r.Header.Get("X-Forwarded-For")
	if xff == "" {
		return remote
	}
	var chain []string
	for _, x := range strings.Split(xff, ",") {
		if t := strings.TrimSpace(x); t != "" {
			chain = append(chain, t)
		}
	}
	if len(chain) == 0 {
		return remote
	}
	idx := len(chain) - trustProxyHops
	if idx < 0 {
		idx = 0
	}
	if reIPChars.MatchString(chain[idx]) {
		return chain[idx]
	}
	return remote
}

type limitEntry struct {
	n     int
	reset int64
}

var limits = map[string]*limitEntry{} // 自助上架：每 IP 10 分钟最多 10 次

const limitMapCap = 10000 // 限流表上限，防伪造 IP 撑爆内存（DS P1-8）

func pruneLimitMap(m map[string]*limitEntry) {
	now := nowMs()
	for k, e := range m {
		if e.reset < now {
			delete(m, k)
		}
	}
}
func limited(ip string) bool {
	now := nowMs()
	e := limits[ip]
	if e == nil || e.reset < now {
		if len(limits) >= limitMapCap {
			pruneLimitMap(limits)
		}
		if len(limits) >= limitMapCap {
			return true // 表满且无过期可清：宁可限流不可膨胀
		}
		e = &limitEntry{reset: now + 10*60*1000}
		limits[ip] = e
	}
	e.n++
	return e.n > 10
}

var loginAttempts = map[string]*limitEntry{} // 登录：每 IP+账号 15 分钟最多 10 次失败

func loginKey(ip, username string) string {
	return ip + "|" + strings.ToLower(strings.TrimSpace(username))
}
func isLoginBlocked(ip, username string) bool {
	e := loginAttempts[loginKey(ip, username)]
	if e == nil {
		return false
	}
	if e.reset < nowMs() {
		delete(loginAttempts, loginKey(ip, username))
		return false
	}
	return e.n >= 10
}
func recordLoginFailure(ip, username string) {
	k := loginKey(ip, username)
	e := loginAttempts[k]
	if e == nil || e.reset < nowMs() {
		if len(loginAttempts) >= limitMapCap {
			pruneLimitMap(loginAttempts)
		}
		if len(loginAttempts) >= limitMapCap {
			return
		}
		e = &limitEntry{reset: nowMs() + 15*60*1000}
		loginAttempts[k] = e
	}
	e.n++
}
func clearLoginAttempts(ip, username string) { delete(loginAttempts, loginKey(ip, username)) }

/* ---------------- 输入清理 ---------------- */
func cleanFields(v any) Obj {
	out := Obj{}
	f := asObj(v)
	if f == nil {
		return out
	}
	keys := make([]string, 0, len(f))
	for k := range f {
		keys = append(keys, k)
	}
	sort.Strings(keys) // Go map 无序，排序保证上限截断确定性
	n := 0
	for _, k := range keys {
		if n >= 60 {
			break
		}
		if utf8.RuneCountInString(k) > 40 || k == "__proto__" || k == "constructor" || k == "prototype" {
			continue
		}
		s, ok := f[k].(string)
		if !ok {
			continue
		}
		if v := strings.TrimSpace(s); v != "" {
			if utf8.RuneCountInString(v) > 500 {
				v = string([]rune(v)[:500])
			}
			out[k] = v
			n++
		}
	}
	return out
}

var reDataImage = regexp.MustCompile(`^data:image/(png|jpeg|gif|webp);`)

func cleanImage(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	if !(reDataImage.MatchString(s) || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")) {
		return ""
	}
	if len(s) > 2*1024*1024 {
		return ""
	}
	return s
}

/* ---------------- 公开数据 / 价格 ---------------- */
func publicFieldHiddenKeys() map[string]bool {
	pf := asArr(settings()["productFields"])
	if pf == nil {
		return nil
	}
	hidden := map[string]bool{}
	for _, item := range pf {
		fd := asObj(item)
		if fd != nil && (jsTruthy(fd["adminOnly"]) || fd["show"] == false) {
			hidden[jsStr(fd["key"])] = true
		}
	}
	return hidden
}

var (
	reNonNumDot  = regexp.MustCompile(`[^\d.]`)
	reFloatPref  = regexp.MustCompile(`^\d*(?:\.\d*)?`)
	reRatio      = regexp.MustCompile(`^\s*1?\s*[:：比]\s*(\d+(?:\.\d+)?)`)
	reAdminPath1 = regexp.MustCompile(`^https?://[^/]+/`)
	reAdminPath2 = regexp.MustCompile(`[^A-Za-z0-9_-]`)
	reSlashEdges = regexp.MustCompile(`^/+|/+$`)
)

func jsParseFloat(s string) float64 {
	m := reFloatPref.FindString(s)
	if m == "" || m == "." {
		return math.NaN()
	}
	f, err := strconv.ParseFloat(m, 64)
	if err != nil {
		return math.NaN()
	}
	return f
}
func calcTotalServer(p Obj) string {
	f := asObj(p["fields"])
	if f == nil {
		f = Obj{}
	}
	raw := strings.TrimSpace(jsStr(f["coins"]))
	if raw == "" {
		return ""
	}
	c := jsParseFloat(reNonNumDot.ReplaceAllString(raw, ""))
	if math.IsNaN(c) || c <= 0 {
		return ""
	}
	var wan float64
	switch {
	case strings.Contains(raw, "亿"):
		wan = c * 10000
	case strings.Contains(raw, "万"):
		wan = c
	default:
		wan = c * 100
	}
	ratioStr := strings.TrimSpace(jsStr(f["coinRate"]))
	if ratioStr == "" {
		return ""
	}
	var ratio float64
	if m := reRatio.FindStringSubmatch(ratioStr); m != nil {
		ratio, _ = strconv.ParseFloat(m[1], 64)
	} else {
		ratio = jsParseFloat(reNonNumDot.ReplaceAllString(ratioStr, ""))
	}
	if math.IsNaN(ratio) || ratio <= 0 {
		return ""
	}
	total := wan / ratio
	if depStr := reNonNumDot.ReplaceAllString(jsStr(f["deposit"]), ""); depStr != "" {
		if d := jsParseFloat(depStr); !math.IsNaN(d) && d > 0 {
			total += d
		}
	}
	return "¥" + strconv.FormatInt(int64(math.Floor(total+0.5)), 10)
}

// cleanVerified 清洗商品核实标记（扫码核实写入，前台只展示 verifiedAt/verifiedCoins）
func cleanVerified(dst, src Obj) {
	if v, present := src["verifiedAt"]; present {
		if n := jsNum(v); n > 0 {
			dst["verifiedAt"] = n
		} else {
			delete(dst, "verifiedAt")
		}
	}
	if v, present := src["verifiedCoins"]; present {
		if n := jsNum(v); n > 0 {
			dst["verifiedCoins"] = n
		} else {
			delete(dst, "verifiedCoins")
		}
	}
	if v, present := src["verifiedLevel"]; present {
		if n := int(jsNum(v)); n > 0 && n < 1000 {
			dst["verifiedLevel"] = float64(n)
		} else {
			delete(dst, "verifiedLevel")
		}
	}
	if v, present := src["verifiedRankpoint"]; present {
		if n := int(jsNum(v)); n > 0 && n < 1000000 {
			dst["verifiedRankpoint"] = float64(n)
		} else {
			delete(dst, "verifiedRankpoint")
		}
	}
}

func publicProduct(p Obj) Obj {
	hidden := publicFieldHiddenKeys()
	fields := Obj{}
	for k, v := range asObj(p["fields"]) {
		// [安全 v1.4.0] 比例/押金/联系电话永远不下发前台
		if k == "coinRate" || k == "deposit" || k == "phone" {
			continue
		}
		if hidden[k] {
			continue
		}
		fields[k] = v
	}
	img := p["image"]
	if img == nil {
		img = ""
	}
	return Obj{
		"id": p["id"], "name": p["name"], "fields": fields, "image": img,
		"status": p["status"], "createdAt": p["createdAt"], "total": calcTotalServer(p),
		"pinned": jsTruthy(p["pinned"]), "highlight": jsTruthy(p["highlight"]),
		"verifiedAt": jsNum(p["verifiedAt"]), "verifiedCoins": jsNum(p["verifiedCoins"]),
	}
}
func publicProducts() []any {
	out := []any{}
	for _, item := range products() {
		p := asObj(item)
		if p != nil && p["status"] == "on" {
			out = append(out, publicProduct(p))
		}
	}
	return out
}
func publicSettings() Obj {
	s := settings()
	orNull := func(v any) any {
		if v == nil {
			return nil
		}
		return v
	}
	arrOrNull := func(v any) any {
		if a := asArr(v); a != nil {
			return a
		}
		return nil
	}
	objOrNull := func(v any) any {
		if o := asObj(v); o != nil {
			return o
		}
		return nil
	}
	_ = orNull
	return Obj{
		"storeName":     strOr(s["storeName"], "游戏账号租赁"),
		"contact":       strOr(s["contact"], ""),
		"copyTemplate":  strOr(s["copyTemplate"], "编号：{id}（{name}）"),
		"filters":       arrOrNull(s["filters"]),
		"productFields": arrOrNull(s["productFields"]),
		"cs":            objOrNull(s["cs"]),
		"popup":         objOrNull(s["popup"]),
		"agreement":     objOrNull(s["agreement"]),
		"relinkEnabled": strings.TrimSpace(jsStr(s["relinkApiKey"])) != "" && jsTruthy(s["showVerify"]),
		"requireVerify": jsTruthy(s["showVerify"]) && jsTruthy(s["requireVerify"]),
	}
}
func strOr(v any, d string) string {
	if s := jsStr(v); s != "" {
		return s
	}
	return d
}
func statePayload() Obj {
	prods := []any{}
	for _, item := range products() {
		p := asObj(item)
		if p == nil {
			continue
		}
		cp := Obj{}
		for k, v := range p {
			cp[k] = v
		}
		cp["total"] = calcTotalServer(p)
		prods = append(prods, cp)
	}
	pend := asArr(db["pending"])
	if pend == nil {
		pend = []any{}
	}
	return Obj{
		"ok": true, "mustChangePassword": adminObj() == nil,
		"settings": sanitizedSettings(settings()), "products": prods, "pending": pend,
	}
}
func padID(n int) string { return fmt.Sprintf("%04d", n) }
func nextProductID() string {
	s := settings()
	n := int(jsNum(s["nextId"]))
	if n < 1 {
		n = 1
	}
	exists := func(id string) bool {
		for _, item := range products() {
			if p := asObj(item); p != nil && jsStr(p["id"]) == id {
				return true
			}
		}
		return false
	}
	id := padID(n)
	for exists(id) {
		n++
		id = padID(n)
	}
	s["nextId"] = float64(n + 1)
	return id
}

/* ---------------- 设置清洗（PUT / 恢复共用） ---------------- */
func cleanFilters(v any) []any {
	arr := asArr(v)
	if arr == nil {
		return []any{}
	}
	out := []any{}
	for _, item := range arr {
		if len(out) >= 20 {
			break
		}
		g := asObj(item)
		if g == nil {
			g = Obj{}
		}
		opts := []any{}
		for _, o := range asArr(g["options"]) {
			if len(opts) >= 50 {
				break
			}
			if s := cleanStr(o, 40); s != "" {
				opts = append(opts, s)
			}
		}
		out = append(out, Obj{
			"id": cleanStr(g["id"], 40), "label": cleanStr(g["label"], 20),
			"field": cleanStr(g["field"], 20), "auto": jsTruthy(g["auto"]),
			"multi": jsTruthy(g["multi"]), "options": opts,
		})
	}
	return out
}
func cleanProductFields(v any) []any {
	arr := asArr(v)
	if arr == nil {
		return []any{}
	}
	out := []any{}
	for _, item := range arr {
		if len(out) >= 40 {
			break
		}
		fd := asObj(item)
		if fd == nil {
			fd = Obj{}
		}
		typ := jsStr(fd["type"])
		if typ != "select" && typ != "textarea" && typ != "multi" && typ != "expcard" {
			typ = "text"
		}
		opts := []any{}
		for _, o := range asArr(fd["options"]) {
			if len(opts) >= 50 {
				break
			}
			opts = append(opts, cleanStr(o, 40))
		}
		out = append(out, Obj{
			"key": cleanStr(fd["key"], 40), "label": cleanStr(fd["label"], 30),
			"short": cleanStr(fd["short"], 30), "note": cleanStr(fd["note"], 100),
			"type": typ, "options": opts,
			"adminOnly": jsTruthy(fd["adminOnly"]), "filter": jsTruthy(fd["filter"]),
			"show": jsTruthy(fd["show"]), "required": jsTruthy(fd["required"]),
			"frozen": jsTruthy(fd["frozen"]),
		})
	}
	return out
}
func cleanCS(v any) Obj {
	cs := asObj(v)
	if cs == nil {
		cs = Obj{}
	}
	return Obj{
		"enabled": cs["enabled"] != false,
		"wechat":  cleanStr(cs["wechat"], 100), "qq": cleanStr(cs["qq"], 100),
		"phone": cleanStr(cs["phone"], 100), "hours": cleanStr(cs["hours"], 100),
		"note": cleanStr(cs["note"], 500), "qrImage": cleanImage(cs["qrImage"]),
	}
}
func cleanPopup(v any) Obj {
	pop := asObj(v)
	if pop == nil {
		pop = Obj{}
	}
	return Obj{"enabled": pop["enabled"] != false, "content": cleanStr(pop["content"], 4000)}
}
func cleanAgreement(v any) Obj {
	agr := asObj(v)
	if agr == nil {
		agr = Obj{}
	}
	return Obj{
		"enabled": agr["enabled"] != false,
		"title":   cleanStr(agr["title"], 50), "content": cleanStr(agr["content"], 4000),
	}
}
func cleanAdminPathInput(v any) string {
	ap := cleanStr(v, 80)
	ap = reAdminPath1.ReplaceAllString(ap, "")
	ap = strings.TrimLeft(ap, "/")
	return reAdminPath2.ReplaceAllString(ap, "")
}

func cleanRestoredPending(list any, fallback []any) []any {
	arr := asArr(list)
	if arr == nil {
		if fallback == nil {
			return []any{}
		}
		return fallback
	}
	out := []any{}
	for _, item := range arr {
		if len(out) >= 500 {
			break
		}
		x := asObj(item)
		if x == nil || !jsTruthy(x["id"]) {
			continue
		}
		created := jsNum(x["createdAt"])
		if created == 0 {
			created = float64(nowMs())
		}
		np := Obj{
			"id": cleanStr(x["id"], 40), "name": cleanStr(x["name"], 60),
			"contact": cleanStr(x["contact"], 100), "fields": cleanFields(x["fields"]),
			"image": cleanImage(x["image"]), "createdAt": created,
		}
		cleanVerified(np, x)
		out = append(out, np)
	}
	return out
}

func cleanRestoredSettings(cur, inc Obj) Obj {
	if inc == nil {
		return cur
	}
	out := Obj{}
	for k, v := range cur {
		out[k] = v
	}
	if v, ok := inc["storeName"]; ok {
		out["storeName"] = strOr(cleanStr(v, 40), "游戏账号租赁")
	}
	if v, ok := inc["contact"]; ok {
		out["contact"] = cleanStr(v, 100)
	}
	if v, ok := inc["copyTemplate"]; ok {
		out["copyTemplate"] = strOr(cleanStr(v, 80), "编号：{id}（{name}）")
	}
	if v, ok := inc["nextId"]; ok {
		if n := int(jsNum(v)); n >= 1 {
			out["nextId"] = float64(n)
		}
	}
	if v, ok := inc["adminPath"]; ok {
		ap := cleanAdminPathInput(v)
		if len(ap) >= 4 && !strings.EqualFold(ap, "api") && !strings.EqualFold(ap, "index.html") {
			out["adminPath"] = ap
		}
	}
	if v, ok := inc["filters"]; ok {
		out["filters"] = cleanFilters(v)
	}
	if v, ok := inc["productFields"]; ok {
		out["productFields"] = cleanProductFields(v)
	}
	if v, ok := inc["cs"]; ok {
		out["cs"] = cleanCS(v)
	}
	if v, ok := inc["popup"]; ok {
		out["popup"] = cleanPopup(v)
	}
	if v, ok := inc["agreement"]; ok {
		out["agreement"] = cleanAgreement(v)
	}
	if v, ok := inc["requireVerify"]; ok {
		out["requireVerify"] = jsTruthy(v)
	}
	if v, ok := inc["showVerify"]; ok {
		out["showVerify"] = jsTruthy(v)
	}
	if v, ok := inc["webdav"]; ok {
		prevW := asObj(cur["webdav"])
		if prevW == nil {
			prevW = Obj{}
		}
		wd := asObj(v)
		if wd == nil {
			wd = Obj{}
		}
		pwd := cleanStr(wd["password"], 300)
		if pwd == "" {
			pwd = jsStr(prevW["password"])
		}
		remoteDir := reSlashEdges.ReplaceAllString(cleanStr(wd["remoteDir"], 200), "")
		if remoteDir == "" {
			remoteDir = "shop-backups"
		}
		out["webdav"] = Obj{
			"enabled":     wd["enabled"] != false,
			"url":         strings.TrimRight(cleanStr(wd["url"], 500), "/"),
			"username":    cleanStr(wd["username"], 200),
			"password":    pwd,
			"remoteDir":   remoteDir,
			"lastSyncAt":  jsNum(wd["lastSyncAt"]),
			"lastSyncOk":  jsTruthy(wd["lastSyncOk"]),
			"lastSyncMsg": cleanStr(wd["lastSyncMsg"], 200),
		}
	}
	if jsStr(out["adminPath"]) == "" {
		out["adminPath"] = genAdminPath()
	}
	return out
}

// 恢复统一实现（调用方持有 mu），恢复前自动留本地快照；快照失败中止恢复（DS P1-3）
func applyRestorePayload(b Obj) (Obj, int) {
	if b == nil || asArr(b["products"]) == nil {
		return Obj{"ok": false, "msg": "备份文件缺少商品数据"}, 400
	}
	if _, err := backupDB(true); err != nil {
		return Obj{"ok": false, "msg": "恢复前自动备份失败，已中止恢复，请先检查服务器存储"}, 500
	}
	prods := []any{}
	for _, item := range asArr(b["products"]) {
		if len(prods) >= 3000 {
			break
		}
		x := asObj(item)
		if x == nil || !jsTruthy(x["id"]) || !jsTruthy(x["name"]) {
			continue
		}
		created := jsNum(x["createdAt"])
		if created == 0 {
			created = float64(nowMs())
		}
		status := "on"
		if x["status"] == "off" {
			status = "off"
		}
		np := Obj{
			"id": cleanStr(x["id"], 40), "name": cleanStr(x["name"], 60),
			"fields": cleanFields(x["fields"]), "image": cleanImage(x["image"]),
			"status": status, "createdAt": created,
			"pinned": jsTruthy(x["pinned"]), "highlight": jsTruthy(x["highlight"]),
		}
		cleanVerified(np, x)
		prods = append(prods, np)
	}
	db["products"] = prods
	db["settings"] = cleanRestoredSettings(settings(), asObj(b["settings"]))
	db["pending"] = cleanRestoredPending(b["pending"], asArr(db["pending"]))
	if jsStr(settings()["adminPath"]) == "" {
		settings()["adminPath"] = genAdminPath()
	}
	if err := saveDB(); err != nil {
		return Obj{"ok": false, "msg": "保存失败，请稍后重试"}, 500
	}
	fmt.Println("[shop] 数据已恢复，商品数:", len(prods))
	return Obj{"ok": true, "msg": "数据已恢复", "products": len(prods)}, 200
}

/* ---------------- 接口 ---------------- */
func authRoute(w http.ResponseWriter, r *http.Request, fn func()) {
	if !authed(r) {
		sendJSON(w, r, 401, Obj{"ok": false, "msg": "未登录或登录已过期"})
		return
	}
	fn()
}
func badJSON(w http.ResponseWriter, r *http.Request) {
	sendJSON(w, r, 400, Obj{"ok": false, "msg": "请求格式错误"})
}

var (
	reProductID  = regexp.MustCompile(`^/api/admin/products/([^/]+)$`)
	rePendingID  = regexp.MustCompile(`^/api/admin/pending/([^/]+)$`)
	rePendingAct = regexp.MustCompile(`^/api/admin/pending/([^/]+)/(approve|reject)$`)
	reBackupName = regexp.MustCompile(`^/api/admin/backups/([^/]+)$`)
	reBackupFile = regexp.MustCompile(`^[A-Za-z0-9._-]+\.json$`)
	reSpace      = regexp.MustCompile(`\s`)
)


/* ---------------- Relink 核实接口（后台/公开共用） ---------------- */

var relinkLimits = map[string]*limitEntry{} // 公开核实限流：qr 10次/小时、verify 3次/小时（按 IP）

func relinkLimited(ip, kind string, max int) bool {
	now := nowMs()
	k := ip + "|" + kind
	e := relinkLimits[k]
	if e == nil || e.reset < now {
		if len(relinkLimits) >= limitMapCap {
			pruneLimitMap(relinkLimits)
		}
		if len(relinkLimits) >= limitMapCap {
			return true
		}
		e = &limitEntry{reset: now + 60*60*1000}
		relinkLimits[k] = e
	}
	e.n++
	return e.n > max
}

func relinkQR(w http.ResponseWriter, r *http.Request, g *lockGuard) {
	b, ok := readJSONBody(r)
	if !ok {
		badJSON(w, r)
		return
	}
	channel := jsStr(b["channel"])
	if channel != "qq" && channel != "wechat" {
		channel = "qq"
	}
	apiKey := strings.TrimSpace(jsStr(settings()["relinkApiKey"]))
	if apiKey == "" {
		sendJSON(w, r, 400, Obj{"ok": false, "msg": "店主尚未开启扫码核实"})
		return
	}
	g.unlock() // 网络调用锁外执行
	data, err := relinkGET(apiKey, "/api/v1/login/"+channel+"/qr", "")
	g.lockWrite()
	if err != nil {
		sendJSON(w, r, 502, Obj{"ok": false, "msg": err.Error()})
		return
	}
	token := firstStr(data, "frameworkToken", "framework_token", "token")
	qr := firstStr(data, "qr_image", "qrImage", "qr_url", "qrUrl", "url")
	if token == "" || qr == "" {
		sendJSON(w, r, 502, Obj{"ok": false, "msg": "Relink 未返回二维码，请稍后重试"})
		return
	}
	sid := relinkNewSession(token, channel)
	out := Obj{"ok": true, "sessionId": sid, "channel": channel, "expireAt": float64(nowMs() + 5*60*1000)}
	if strings.HasPrefix(qr, "http") {
		out["qrUrl"] = qr
	} else if strings.HasPrefix(qr, "data:") {
		out["qrImage"] = qr
	} else {
		out["qrImage"] = "data:image/png;base64," + qr
	}
	sendJSON(w, r, 200, out)
}

func relinkStatus(w http.ResponseWriter, r *http.Request, g *lockGuard) {
	sess := relinkGetSession(r.URL.Query().Get("sessionId"))
	if sess == nil {
		sendJSON(w, r, 200, Obj{"ok": true, "status": "expired", "msg": "二维码已过期，请重新扫码"})
		return
	}
	if sess.result != nil {
		sendJSON(w, r, 200, Obj{"ok": true, "status": "done", "msg": "核实已完成"})
		return
	}
	apiKey := strings.TrimSpace(jsStr(settings()["relinkApiKey"]))
	g.unlock()
	data, err := relinkGET(apiKey, "/api/v1/login/"+sess.channel+"/status", sess.token)
	g.lockWrite()
	if err != nil {
		sendJSON(w, r, 502, Obj{"ok": false, "msg": err.Error()})
		return
	}
	st := firstStr(data, "status")
	code := int(jsNum(data["code"]))
	status, msg := "waiting", "等待扫码…"
	switch {
	case st == "done" || code == 0:
		status, msg = "done", "扫码成功，正在拉取核实数据…"
	case st == "scanned" || code == 2:
		status, msg = "scanned", "已扫码，请在手机上确认"
	case st == "expired":
		status, msg = "expired", "二维码已过期，请重新扫码"
	case st == "risk_control":
		status, msg = "error", "触发风控，请稍后再试或换微信扫码"
	}
	sendJSON(w, r, 200, Obj{"ok": true, "status": status, "msg": msg})
}

func relinkVerify(w http.ResponseWriter, r *http.Request, g *lockGuard) {
	b, ok := readJSONBody(r)
	if !ok {
		badJSON(w, r)
		return
	}
	sid := jsStr(b["sessionId"])
	sess := relinkGetSession(sid)
	if sess == nil {
		sendJSON(w, r, 400, Obj{"ok": false, "msg": "扫码会话已过期，请重新扫码"})
		return
	}
	if sess.result != nil {
		sendJSON(w, r, 400, Obj{"ok": false, "msg": "该会话已核实过，请勿重复提交"})
		return
	}
	apiKey := strings.TrimSpace(jsStr(settings()["relinkApiKey"]))
	if apiKey == "" {
		sendJSON(w, r, 400, Obj{"ok": false, "msg": "店主尚未开启扫码核实"})
		return
	}
	token := sess.token
	g.unlock() // 两次网络调用（各 3 积分）锁外执行
	assets, err1 := relinkGET(apiKey, "/api/v1/df/person/assets", token)
	var info Obj
	var err2 error
	if err1 == nil {
		info, err2 = relinkGET(apiKey, "/api/v1/df/person/personalinfo", token)
	}
	g.lockWrite()
	if err1 != nil {
		relinkDropSession(sid)
		sendJSON(w, r, 502, Obj{"ok": false, "msg": err1.Error()})
		return
	}
	if err2 != nil {
		relinkDropSession(sid)
		sendJSON(w, r, 502, Obj{"ok": false, "msg": err2.Error()})
		return
	}
	result := parseRelinkVerify(assets, info)
	relinkStoreResult(sid, result) // 结果存服务端 session，token 清除；上架提交时绑定
	sendJSON(w, r, 200, result)
}

// apiRoute 调用时持有 mu（经 guard 跟踪）；WebDAV 网络调用/scrypt 处临时释放
func apiRoute(w http.ResponseWriter, r *http.Request, p string, g *lockGuard) {
	method := r.Method
	// [安全 v1.4.0] 默认密码未修改前，服务端拒绝除改密/状态/登出外的全部后台接口
	if strings.HasPrefix(p, "/api/admin/") &&
		p != "/api/admin/login" && p != "/api/admin/logout" &&
		p != "/api/admin/state" && p != "/api/admin/password" &&
		authed(r) && adminObj() == nil {
		sendJSON(w, r, 403, Obj{"ok": false, "msg": "请先修改默认密码", "mustChangePassword": true})
		return
	}
	if method == "GET" && p == "/api/health" {
		sendJSON(w, r, 200, Obj{"ok": true})
		return
	}
	if method == "GET" && p == "/api/store" {
		sendJSON(w, r, 200, Obj{"ok": true, "settings": publicSettings(), "products": publicProducts()})
		return
	}
	if method == "GET" && p == "/api/df" {
		sendJSON(w, r, 200, dfData())
		return
	}
	if method == "GET" && p == "/api/skins" {
		sendJSON(w, r, 200, skinsData())
		return
	}
	if method == "POST" && p == "/api/admin/skins/update" {
		authRoute(w, r, func() {
			key := jsStr(settings()["relinkApiKey"])
			if key == "" {
				sendJSON(w, r, 400, Obj{"ok": false, "msg": "请先在设置里配置 Relink API Key"})
				return
			}
			g.unlock() // 拉图鉴走网络，锁外执行
			cat, err := fetchSkinsCatalog(key)
			g.lockWrite()
			if err != nil {
				sendJSON(w, r, 502, Obj{"ok": false, "msg": err.Error()})
				return
			}
			sendJSON(w, r, 200, Obj{"ok": true, "redCount": len(asArr(cat["redSkins"])),
				"daggerCount": len(asArr(cat["daggerSkins"])), "updatedAt": cat["updatedAt"]})
		})
		return
	}
	if method == "POST" && p == "/api/admin/df/update" {
		authRoute(w, r, func() {
			cmdStr := os.Getenv("DF_UPDATE_CMD")
			if cmdStr == "" {
				sendJSON(w, r, 500, Obj{"ok": false, "msg": "未配置 DF_UPDATE_CMD，无法手动更新（每日定时更新不受影响）"})
				return
			}
			g.unlock() // 更新脚本跑网络，锁外执行不堵前台
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			out, err := exec.CommandContext(ctx, "sh", "-c", cmdStr).CombinedOutput()
			cancel()
			g.lockWrite()
			if err != nil {
				sendJSON(w, r, 500, Obj{"ok": false, "msg": "更新失败：" + strings.TrimSpace(string(out))})
				return
			}
			d := dfData()
			sendJSON(w, r, 200, Obj{"ok": true, "msg": strings.TrimSpace(string(out)), "version": d["version"], "updatedAt": d["updatedAt"]})
		})
		return
	}

	/* ---- Relink 扫码核实（后台 + 自助上架公开接口；frameworkToken 只存内存，见 relink.go） ---- */
	if method == "POST" && (p == "/api/admin/relink/qr" || p == "/api/relink/qr") {
		if p == "/api/relink/qr" && relinkLimited(clientIP(r), "qr", 10) {
			sendJSON(w, r, 429, Obj{"ok": false, "msg": "扫码请求太频繁，请稍后再试"})
			return
		}
		run := func() { relinkQR(w, r, g) }
		if strings.HasPrefix(p, "/api/admin/") {
			authRoute(w, r, run)
		} else {
			run()
		}
		return
	}
	if method == "GET" && (p == "/api/admin/relink/status" || p == "/api/relink/status") {
		run := func() { relinkStatus(w, r, g) }
		if strings.HasPrefix(p, "/api/admin/") {
			authRoute(w, r, run)
		} else {
			run()
		}
		return
	}
	if method == "POST" && (p == "/api/admin/relink/verify" || p == "/api/relink/verify") {
		if p == "/api/relink/verify" && relinkLimited(clientIP(r), "verify", 3) {
			sendJSON(w, r, 429, Obj{"ok": false, "msg": "核实次数已达上限，请稍后再试"})
			return
		}
		run := func() { relinkVerify(w, r, g) }
		if strings.HasPrefix(p, "/api/admin/") {
			authRoute(w, r, run)
		} else {
			run()
		}
		return
	}

	if method == "POST" && p == "/api/apply" {
		ip := clientIP(r)
		if limited(ip) {
			sendJSON(w, r, 429, Obj{"ok": false, "msg": "提交太频繁，请稍后再试"})
			return
		}
		b, ok := readJSONBody(r)
		if !ok {
			badJSON(w, r)
			return
		}
		name := cleanStr(b["name"], 60)
		contact := cleanStr(b["contact"], 100)
		if name == "" {
			sendJSON(w, r, 400, Obj{"ok": false, "msg": "请填写游戏昵称"})
			return
		}
		if contact == "" {
			sendJSON(w, r, 400, Obj{"ok": false, "msg": "请填写联系方式"})
			return
		}
		// 核实标记只认服务端 session 结果，前端传的 verified* 一律忽略（防伪造徽标）
		var verified Obj
		if sid := jsStr(b["relinkSessionId"]); sid != "" {
			verified = relinkTakeResult(sid)
		}
		if jsTruthy(settings()["showVerify"]) && jsTruthy(settings()["requireVerify"]) && verified == nil {
			sendJSON(w, r, 400, Obj{"ok": false, "msg": "本站要求先扫码核实账号后才能上架"})
			return
		}
		idBytes := make([]byte, 6)
		_, _ = rand.Read(idBytes)
		pend := Obj{
			"id": hex.EncodeToString(idBytes), "name": name, "contact": contact,
			"fields": cleanFields(b["fields"]), "image": cleanImage(b["image"]),
			"createdAt": float64(nowMs()),
		}
		if verified != nil {
			cleanVerified(pend, Obj{
				"verifiedAt": verified["verifiedAt"], "verifiedCoins": verified["coins"],
				"verifiedLevel": verified["level"], "verifiedRankpoint": verified["rankpoint"],
			})
		}
		db["pending"] = append([]any{pend}, pendingList()...)
		if !saveOr500(w, r) {
			return
		}
		fmt.Println("[shop] 收到自助上架申请:", name, "来自", ip)
		sendJSON(w, r, 200, Obj{"ok": true, "msg": "申请已提交，店主审核通过后展示"})
		return
	}

	if method == "POST" && p == "/api/admin/login" {
		b, ok := readJSONBody(r)
		if !ok {
			badJSON(w, r)
			return
		}
		loginIP := clientIP(r)
		username := jsStr(b["username"])
		if isLoginBlocked(loginIP, username) {
			sendJSON(w, r, 429, Obj{"ok": false, "msg": "登录尝试过多，请 15 分钟后再试"})
			return
		}
		admSnap := adminSnapshot()
		g.unlock() // scrypt 锁外算，不堵前台读请求（DS P1-2）
		verified := verifyAdminSnapshot(admSnap, username, jsStr(b["password"]))
		g.lockWrite()
		if !verified {
			recordLoginFailure(loginIP, username)
			sendJSON(w, r, 401, Obj{"ok": false, "msg": "账号或密码错误"})
			return
		}
		clearLoginAttempts(loginIP, username)
		tokBytes := make([]byte, 24)
		_, _ = rand.Read(tokBytes)
		token := hex.EncodeToString(tokBytes)
		sessions[token] = &session{exp: nowMs() + sessionTTL}
		setSession(w, r, token)
		fmt.Println("[shop] 管理员登录成功")
		sendJSON(w, r, 200, statePayload())
		return
	}

	if method == "POST" && p == "/api/admin/logout" {
		if c, err := r.Cookie("shop_session"); err == nil {
			delete(sessions, c.Value)
		}
		clearSession(w, r)
		sendJSON(w, r, 200, Obj{"ok": true})
		return
	}

	if method == "GET" && p == "/api/admin/state" {
		authRoute(w, r, func() { sendJSON(w, r, 200, statePayload()) })
		return
	}

	if method == "PUT" && p == "/api/admin/settings" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			s := settings()
			if v, present := b["adminPath"]; present {
				ap := cleanAdminPathInput(v)
				if len(ap) < 4 {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "后台入口路径至少 4 位（字母/数字/_/-）"})
					return
				}
				if strings.EqualFold(ap, "api") || strings.EqualFold(ap, "index.html") {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "该路径不可用，请换一个"})
					return
				}
				s["adminPath"] = ap
			}
			if v, present := b["storeName"]; present {
				s["storeName"] = strOr(cleanStr(v, 40), "游戏账号租赁")
			}
			if v, present := b["contact"]; present {
				s["contact"] = cleanStr(v, 100)
			}
			if v, present := b["copyTemplate"]; present {
				s["copyTemplate"] = strOr(cleanStr(v, 80), "编号：{id}（{name}）")
			}
			if v, present := b["filters"]; present {
				s["filters"] = cleanFilters(v)
			}
			if v, present := b["productFields"]; present {
				s["productFields"] = cleanProductFields(v)
			}
			if v, present := b["cs"]; present {
				s["cs"] = cleanCS(v)
			}
			if v, present := b["popup"]; present {
				s["popup"] = cleanPopup(v)
			}
			if v, present := b["agreement"]; present {
				s["agreement"] = cleanAgreement(v)
			}
			if v, present := b["requireVerify"]; present {
				s["requireVerify"] = jsTruthy(v)
			}
			if v, present := b["showVerify"]; present {
				s["showVerify"] = jsTruthy(v)
			}
			if v, present := b["relinkApiKey"]; present {
				if k := strings.TrimSpace(cleanStr(v, 200)); k != "" {
					s["relinkApiKey"] = k
				} else if jsTruthy(b["relinkApiKeyClear"]) {
					delete(s, "relinkApiKey")
				} // 留空保持原值（与 WebDAV 密码一致）
			}
			if v, present := b["webdav"]; present {
				wd := asObj(v)
				if wd == nil {
					wd = Obj{}
				}
				prevW := asObj(s["webdav"])
				if prevW == nil {
					prevW = Obj{}
				}
				newPwd := jsStr(wd["password"])
				if utf8.RuneCountInString(newPwd) > 300 {
					newPwd = string([]rune(newPwd)[:300])
				}
				pwd := newPwd
				if pwd == "" {
					pwd = jsStr(prevW["password"]) // 密码留空保持原值
				}
				remoteDir := reSlashEdges.ReplaceAllString(cleanStr(wd["remoteDir"], 200), "")
				if remoteDir == "" {
					remoteDir = "shop-backups"
				}
				s["webdav"] = Obj{
					"enabled":     wd["enabled"] != false,
					"url":         strings.TrimRight(cleanStr(wd["url"], 500), "/"),
					"username":    cleanStr(wd["username"], 200),
					"password":    pwd,
					"remoteDir":   remoteDir,
					"lastSyncAt":  jsNum(prevW["lastSyncAt"]),
					"lastSyncOk":  jsTruthy(prevW["lastSyncOk"]),
					"lastSyncMsg": jsStr(prevW["lastSyncMsg"]),
				}
			}
			if !saveOr500(w, r) {
				return
			}
			sendJSON(w, r, 200, Obj{"ok": true})
		})
		return
	}

	if method == "POST" && p == "/api/admin/webdav/test" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			savedW := asObj(settings()["webdav"])
			if savedW == nil {
				savedW = Obj{}
			}
			pick := func(key string) any {
				if v, present := b[key]; present {
					return v
				}
				return savedW[key]
			}
			pwd := savedW["password"]
			if v, present := b["password"]; present && jsStr(v) != "" {
				pwd = v
			}
			testCfg := Obj{
				"url": pick("url"), "username": pick("username"),
				"password": pwd, "remoteDir": pick("remoteDir"),
			}
			g.unlock()
			err := webdavTestConnection(webdavConfigFrom(testCfg))
			g.lockWrite()
			if err != nil {
				sendJSON(w, r, 200, Obj{"ok": false, "msg": "连接失败：" + err.Error()})
			} else {
				sendJSON(w, r, 200, Obj{"ok": true, "msg": "连接成功，写入测试通过 ✅"})
			}
		})
		return
	}
	if method == "POST" && p == "/api/admin/webdav/sync" {
		authRoute(w, r, func() {
			g.unlock()
			res := syncLatestToWebDAV(true)
			g.lockWrite()
			status := 200
			if !jsTruthy(res["ok"]) {
				status = 500
			}
			sendJSON(w, r, status, res)
		})
		return
	}

	if method == "POST" && p == "/api/admin/password" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			oldP := jsStr(b["old"])
			newP := jsStr(b["new"])
			adm := adminObj()
			var curOk bool
			if adm != nil {
				h, err := hashPassword(oldP, jsStr(adm["salt"]))
				stored, derr := hex.DecodeString(jsStr(adm["hash"]))
				curOk = err == nil && derr == nil && len(h) == len(stored) &&
					subtle.ConstantTimeCompare(h, stored) == 1
			} else {
				curOk = oldP == "admin123"
			}
			if !curOk {
				sendJSON(w, r, 400, Obj{"ok": false, "msg": "原密码错误"})
				return
			}
			if utf8.RuneCountInString(newP) < 8 {
				sendJSON(w, r, 400, Obj{"ok": false, "msg": "新密码至少 8 位"})
				return
			}
			curUser := "admin"
			if adm != nil {
				curUser = jsStr(adm["username"])
			}
			newUser := curUser
			if v, present := b["username"]; present && strings.TrimSpace(jsStr(v)) != "" {
				newUser = cleanStr(v, 40)
				if utf8.RuneCountInString(newUser) < 2 {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "用户名至少 2 个字符"})
					return
				}
				if reSpace.MatchString(newUser) {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "用户名不能包含空格"})
					return
				}
			}
			saltBytes := make([]byte, 16)
			_, _ = rand.Read(saltBytes)
			salt := hex.EncodeToString(saltBytes)
			h, err := hashPassword(newP, salt)
			if err != nil {
				sendJSON(w, r, 500, Obj{"ok": false, "msg": "服务器内部错误"})
				return
			}
			db["admin"] = Obj{"username": newUser, "salt": salt, "hash": hex.EncodeToString(h)}
			if !saveOr500(w, r) {
				return
			}
			cur := ""
			if c, err := r.Cookie("shop_session"); err == nil {
				cur = c.Value
			}
			for k := range sessions {
				if k != cur {
					delete(sessions, k)
				}
			}
			sendJSON(w, r, 200, Obj{"ok": true, "msg": "密码修改成功"})
		})
		return
	}

	if method == "POST" && p == "/api/admin/products" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			name := cleanStr(b["name"], 60)
			if name == "" {
				sendJSON(w, r, 400, Obj{"ok": false, "msg": "请填写游戏昵称"})
				return
			}
			status := "on"
			if b["status"] == "off" {
				status = "off"
			}
			prod := Obj{
				"id": nextProductID(), "name": name,
				"fields": cleanFields(b["fields"]), "image": cleanImage(b["image"]),
				"status": status, "createdAt": float64(nowMs()),
				"pinned": jsTruthy(b["pinned"]), "highlight": jsTruthy(b["highlight"]),
			}
			cleanVerified(prod, b)
			db["products"] = append([]any{prod}, products()...)
			if !saveOr500(w, r) {
				return
			}
			sendJSON(w, r, 200, Obj{"ok": true, "id": prod["id"]})
		})
		return
	}

	if m := reProductID.FindStringSubmatch(p); m != nil {
		id := m[1]
		if method == "PUT" {
			authRoute(w, r, func() {
				var prod Obj
				for _, item := range products() {
					if x := asObj(item); x != nil && jsStr(x["id"]) == id {
						prod = x
						break
					}
				}
				if prod == nil {
					sendJSON(w, r, 404, Obj{"ok": false, "msg": "商品不存在"})
					return
				}
				b, ok := readJSONBody(r)
				if !ok {
					badJSON(w, r)
					return
				}
				if v, present := b["name"]; present {
					name := cleanStr(v, 60)
					if name == "" {
						sendJSON(w, r, 400, Obj{"ok": false, "msg": "请填写游戏昵称"})
						return
					}
					prod["name"] = name
				}
				if v, present := b["fields"]; present {
					prod["fields"] = cleanFields(v)
				}
				if v, present := b["image"]; present {
					prod["image"] = cleanImage(v)
				}
				if v, present := b["status"]; present {
					if v == "off" {
						prod["status"] = "off"
					} else {
						prod["status"] = "on"
					}
				}
				if v, present := b["pinned"]; present {
					prod["pinned"] = jsTruthy(v)
				}
				if v, present := b["highlight"]; present {
					prod["highlight"] = jsTruthy(v)
				}
				cleanVerified(prod, b)
				if !saveOr500(w, r) {
					return
				}
				sendJSON(w, r, 200, Obj{"ok": true})
			})
			return
		}
		if method == "DELETE" {
			authRoute(w, r, func() {
				out := []any{}
				for _, item := range products() {
					if x := asObj(item); x == nil || jsStr(x["id"]) != id {
						out = append(out, item)
					}
				}
				db["products"] = out
				if !saveOr500(w, r) {
					return
				}
				sendJSON(w, r, 200, Obj{"ok": true})
			})
			return
		}
	}

	if m := rePendingAct.FindStringSubmatch(p); m != nil {
		id, action := m[1], m[2]
		authRoute(w, r, func() {
			pend := pendingList()
			idx := -1
			var it Obj
			for i, item := range pend {
				if x := asObj(item); x != nil && jsStr(x["id"]) == id {
					idx, it = i, x
					break
				}
			}
			if idx < 0 {
				sendJSON(w, r, 404, Obj{"ok": false, "msg": "申请不存在"})
				return
			}
			if action == "approve" {
				fields := asObj(it["fields"])
				if fields == nil {
					fields = Obj{}
				}
				img := it["image"]
				if img == nil {
					img = ""
				}
				prod := Obj{
					"id": nextProductID(), "name": it["name"], "fields": fields,
					"image": img, "status": "on", "createdAt": float64(nowMs()),
				}
				cleanVerified(prod, it) // 待审的服务端核实标记随批准带到商品
				db["products"] = append([]any{prod}, products()...)
				fmt.Println("[shop] 审核通过并上架:", jsStr(it["name"]), "编号", prod["id"])
			}
			db["pending"] = append(pend[:idx], pend[idx+1:]...)
			if !saveOr500(w, r) {
				return
			}
			sendJSON(w, r, 200, Obj{"ok": true})
		})
		return
	}

	if m := rePendingID.FindStringSubmatch(p); m != nil && method == "PUT" {
		id := m[1]
		authRoute(w, r, func() {
			var it Obj
			for _, item := range pendingList() {
				if x := asObj(item); x != nil && jsStr(x["id"]) == id {
					it = x
					break
				}
			}
			if it == nil {
				sendJSON(w, r, 404, Obj{"ok": false, "msg": "申请不存在"})
				return
			}
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			if v, present := b["name"]; present {
				name := cleanStr(v, 60)
				if name == "" {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "请填写游戏昵称"})
					return
				}
				it["name"] = name
			}
			if v, present := b["fields"]; present {
				it["fields"] = cleanFields(v)
			}
			if v, present := b["image"]; present {
				it["image"] = cleanImage(v)
			}
			if v, present := b["contact"]; present {
				it["contact"] = cleanStr(v, 100)
			}
			if !saveOr500(w, r) {
				return
			}
			fmt.Println("[shop] 已编辑待审核申请:", jsStr(it["name"]))
			sendJSON(w, r, 200, Obj{"ok": true})
		})
		return
	}

	if method == "GET" && p == "/api/admin/backup" {
		authRoute(w, r, func() {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Content-Disposition", `attachment; filename="shop-backup.json"`)
			w.WriteHeader(200)
			_, _ = w.Write(marshalJSON(exportPayload(), true))
		})
		return
	}

	if method == "POST" && p == "/api/admin/restore" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				sendJSON(w, r, 400, Obj{"ok": false, "msg": "备份文件格式错误"})
				return
			}
			result, status := applyRestorePayload(b)
			sendJSON(w, r, status, result)
		})
		return
	}

	if method == "GET" && p == "/api/admin/webdav/backups" {
		authRoute(w, r, func() {
			g.unlock()
			files, err := webdavListBackups()
			g.lockWrite()
			if err != nil {
				sendJSON(w, r, 200, Obj{"ok": false, "msg": err.Error()})
				return
			}
			sendJSON(w, r, 200, Obj{"ok": true, "files": files})
		})
		return
	}
	if method == "POST" && p == "/api/admin/webdav/download" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			name := jsStr(b["name"])
			g.unlock()
			buf, err := webdavDownloadBackup(name)
			g.lockWrite()
			if err == nil {
				var parsed Obj
				if json.Unmarshal(buf, &parsed) != nil {
					err = fmt.Errorf("下载内容不是有效 JSON")
				} else if asArr(parsed["products"]) == nil {
					err = fmt.Errorf("下载内容不是有效备份（缺少商品数据）")
				} else {
					dir := backupDir()
					_ = os.MkdirAll(dir, 0o755)
					localName := "db-webdav-" + strings.TrimPrefix(name, "db-")
					if werr := os.WriteFile(filepath.Join(dir, localName), buf, 0o644); werr != nil {
						err = werr
					} else {
						fmt.Println("[shop] WebDAV 备份已下载到本地:", localName)
						sendJSON(w, r, 200, Obj{
							"ok": true, "msg": "已下载到本地", "name": localName,
							"products": len(asArr(parsed["products"])), "size": len(buf),
						})
						return
					}
				}
			}
			sendJSON(w, r, 200, Obj{"ok": false, "msg": err.Error()})
		})
		return
	}
	if method == "POST" && p == "/api/admin/webdav/restore" {
		authRoute(w, r, func() {
			b, ok := readJSONBody(r)
			if !ok {
				badJSON(w, r)
				return
			}
			name := jsStr(b["name"])
			ver := dbVersion
			g.unlock()
			buf, err := webdavDownloadBackup(name)
			g.lockWrite()
			if err == nil && dbVersion != ver {
				// 下载期间数据被改过，拒绝用旧备份覆盖（DS P1-5）
				sendJSON(w, r, 409, Obj{"ok": false, "msg": "下载期间数据已被修改，已取消恢复，请重试"})
				return
			}
			if err == nil {
				var parsed Obj
				if json.Unmarshal(buf, &parsed) != nil {
					err = fmt.Errorf("备份内容不是有效 JSON")
				} else {
					result, _ := applyRestorePayload(parsed)
					if !jsTruthy(result["ok"]) {
						err = fmt.Errorf("%s", strOr(result["msg"], "恢复失败"))
					} else {
						fmt.Println("[shop] 已从 WebDAV 备份恢复数据:", name)
						sendJSON(w, r, 200, Obj{
							"ok": true, "msg": "已从「" + name + "」恢复数据",
							"products": len(products()),
						})
						return
					}
				}
			}
			sendJSON(w, r, 200, Obj{"ok": false, "msg": err.Error()})
		})
		return
	}

	if method == "GET" && p == "/api/admin/backups" {
		authRoute(w, r, func() {
			files := []any{}
			for _, name := range listBackupNames() {
				var size, mtime int64
				if st, err := os.Stat(filepath.Join(backupDir(), name)); err == nil {
					size, mtime = st.Size(), st.ModTime().UnixMilli()
				}
				files = append(files, Obj{"name": name, "size": size, "mtime": mtime})
			}
			sort.Slice(files, func(i, j int) bool {
				return files[i].(Obj)["mtime"].(int64) > files[j].(Obj)["mtime"].(int64)
			})
			sendJSON(w, r, 200, Obj{"ok": true, "files": files})
		})
		return
	}

	if m := reBackupName.FindStringSubmatch(p); m != nil {
		name := m[1]
		if !reBackupFile.MatchString(name) {
			sendJSON(w, r, 400, Obj{"ok": false, "msg": "文件名不合法"})
			return
		}
		authRoute(w, r, func() {
			fp := filepath.Join(backupDir(), name)
			switch method {
			case "DELETE":
				if err := os.Remove(fp); err != nil {
					sendJSON(w, r, 404, Obj{"ok": false, "msg": "备份不存在"})
					return
				}
				fmt.Println("[shop] 已删除备份:", name)
				sendJSON(w, r, 200, Obj{"ok": true})
			case "POST":
				raw, err := os.ReadFile(fp)
				var b Obj
				if err != nil || json.Unmarshal(raw, &b) != nil {
					sendJSON(w, r, 404, Obj{"ok": false, "msg": "备份不存在或已损坏"})
					return
				}
				if asArr(b["products"]) == nil {
					sendJSON(w, r, 400, Obj{"ok": false, "msg": "备份文件数据不完整"})
					return
				}
				result, status := applyRestorePayload(b)
				if status == 200 {
					fmt.Println("[shop] 已从本地备份恢复:", name)
				}
				sendJSON(w, r, status, result)
			default:
				sendJSON(w, r, 405, Obj{"ok": false, "msg": "不支持该方法"})
			}
		})
		return
	}

	sendJSON(w, r, 404, Obj{"ok": false, "msg": "接口不存在"})
}

/* ---------------- 首页注入 / 静态文件 ---------------- */
func escHTML(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}
func injectBoot(html string) string {
	pub := publicSettings()
	prods := []any{}
	for _, item := range publicProducts() {
		p := item.(Obj)
		prods = append(prods, Obj{
			"id": p["id"], "name": p["name"], "fields": p["fields"],
			"status": p["status"], "total": p["total"],
			"pinned": p["pinned"], "highlight": p["highlight"], "image": p["image"],
			"verifiedAt": p["verifiedAt"], "verifiedCoins": p["verifiedCoins"],
		})
	}
	payload := strings.ReplaceAll(
		string(marshalJSON(Obj{"settings": pub, "products": prods}, false)), "<", `\u003c`)
	html = strings.Replace(html, "<head>",
		"<head><script>window.__BOOT="+payload+";</script>", 1)
	nm := escHTML(strOr(pub["storeName"], "游戏账号租赁"))
	return strings.ReplaceAll(html, ">游戏账号租赁<", ">"+nm+"<")
}

func serveAdminEntry(w http.ResponseWriter, r *http.Request) {
	buf, err := publicFS.ReadFile("public/index.html")
	if err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(404)
		_, _ = w.Write([]byte("文件不存在"))
		return
	}
	html := injectBoot(string(buf))
	html = strings.Replace(html, "<head>",
		`<head><style id="amCss">body.admin-mode .site-header,body.admin-mode main.container,body.admin-mode .site-footer{display:none!important}body.admin-mode #adminLoginView{display:flex!important}</style>`, 1)
	html = strings.Replace(html, "<body>", `<body class="admin-mode">`, 1)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_, _ = w.Write([]byte(html))
}

var (
	reHiddenSeg = regexp.MustCompile(`(^|/)\.`)
	reDataSeg   = regexp.MustCompile(`(?i)(^|/)(data|backups)(/|$)`)
)

func serveStatic(w http.ResponseWriter, r *http.Request, p string) {
	if r.Method != "GET" && r.Method != "HEAD" {
		sendJSON(w, r, 405, Obj{"ok": false, "msg": "不支持该方法"})
		return
	}
	rel := strings.TrimLeft(p, "/")
	if p == "/" {
		rel = "index.html"
	}
	// [安全] 拒绝空字节、隐藏文件、data/backups 段与路径穿越（embed FS 本身也出不去）
	if strings.ContainsRune(rel, '\x00') || reHiddenSeg.MatchString(rel) || reDataSeg.MatchString(rel) {
		sendJSON(w, r, 403, Obj{"ok": false, "msg": "禁止访问"})
		return
	}
	clean := path.Clean("/" + rel)
	if clean == "/" || strings.HasPrefix(clean, "/../") {
		sendJSON(w, r, 403, Obj{"ok": false, "msg": "禁止访问"})
		return
	}
	rel = strings.TrimPrefix(clean, "/")
	entry := staticCache[rel]
	if entry == nil {
		buf, err := publicFS.ReadFile("public/" + rel)
		if err != nil {
			sendJSON(w, r, 404, Obj{"ok": false, "msg": "文件不存在"})
			return
		}
		entry = &staticEntry{buf: buf, etag: etagFor(buf)}
	}
	ext := strings.ToLower(path.Ext(rel))
	contentType := mimeTypes[ext]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if ext == ".html" {
		html := injectBoot(string(entry.buf))
		sendBuffer(w, r, []byte(html), contentType, "public, max-age=0, must-revalidate", nil)
		return
	}
	sendBuffer(w, r, entry.buf, contentType, "public, max-age=0, must-revalidate", entry)
}

/* ---------------- 主服务 ---------------- */
func handler(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	// 读请求走读锁并行处理；写请求及需临时释放锁做 WebDAV 网络调用的接口走写锁
	g := &lockGuard{}
	if (r.Method == "GET" || r.Method == "HEAD") && p != "/api/admin/webdav/backups" && p != "/api/admin/relink/status" && p != "/api/relink/status" {
		mu.RLock()
		g.held, g.read = true, true
	} else {
		mu.Lock()
		g.held = true
	}
	defer g.unlock()
	defer func() {
		if rec := recover(); rec != nil {
			fmt.Fprintln(os.Stderr, "[shop] 请求处理出错:", rec)
			sendJSON(w, r, 500, Obj{"ok": false, "msg": "服务器内部错误"})
		}
	}()
	if strings.HasPrefix(p, "/api/") {
		apiRoute(w, r, p, g)
		return
	}
	if ap := jsStr(settings()["adminPath"]); ap != "" && p == "/"+ap {
		serveAdminEntry(w, r)
		return
	}
	serveStatic(w, r, p)
}

func main() {
	initDB()
	_, _ = backupDB(false)
	go func() { // 每小时检查每日快照
		for range time.Tick(time.Hour) {
			mu.Lock()
			_, _ = backupDB(false)
			mu.Unlock()
		}
	}()
	go func() { // 定期清理过期会话与限流条目（DS P1-8）
		for range time.Tick(time.Hour) {
			mu.Lock()
			now := nowMs()
			for k, v := range sessions {
				if v.exp < now {
					delete(sessions, k)
				}
			}
			pruneLimitMap(limits)
			pruneLimitMap(loginAttempts)
			mu.Unlock()
		}
	}()
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "[shop] 启动失败:", err)
		os.Exit(1)
	}
	fmt.Println("==============================================")
	fmt.Println("  🎮 游戏账号租赁店铺已启动 (Go)")
	fmt.Printf("  前台访问:  http://服务器IP:%d/\n", port)
	fmt.Printf("  后台入口:  http://服务器IP:%d/%s\n", port, jsStr(settings()["adminPath"]))
	fmt.Println("  后台登录:  页面底部「后台管理」（默认 admin / admin123）")
	fmt.Println("  数据文件:  " + dataFile + " （备份复制它即可）")
	fmt.Println("==============================================")
	srv := &http.Server{ // 超时防慢速攻击（DS P1-6）
		Handler:           http.HandlerFunc(handler),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	if err := srv.Serve(ln); err != nil {
		fmt.Fprintln(os.Stderr, "[shop] 服务退出:", err)
		os.Exit(1)
	}
}
