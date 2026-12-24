package main

/* WebDAV 异地备份（与 Node 版行为一致：MKCOL 逐级建目录、PUT 上传、
 * PROPFIND 列版本、GET 下载恢复；跨源重定向不带 Authorization） */

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type webdavConfig struct {
	enabled   bool
	url       string
	username  string
	password  string
	remoteDir string
}

func webdavConfigFrom(src Obj) webdavConfig {
	if src == nil {
		src = Obj{}
	}
	remoteDir := reSlashEdges.ReplaceAllString(strings.TrimSpace(jsStr(src["remoteDir"])), "")
	if remoteDir == "" {
		remoteDir = "shop-backups"
	}
	return webdavConfig{
		enabled:   src["enabled"] != false,
		url:       strings.TrimRight(strings.TrimSpace(jsStr(src["url"])), "/"),
		username:  jsStr(src["username"]),
		password:  jsStr(src["password"]),
		remoteDir: remoteDir,
	}
}

// 调用方不持有 mu
func currentWebdavConfig() webdavConfig {
	mu.RLock()
	defer mu.RUnlock()
	return webdavConfigFrom(asObj(settings()["webdav"]))
}

func (cfg webdavConfig) authHeader() string {
	if cfg.username == "" && cfg.password == "" {
		return ""
	}
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(cfg.username+":"+cfg.password))
}
func (cfg webdavConfig) remoteBase() string {
	parts := strings.Split(cfg.remoteDir, "/")
	for i, p := range parts {
		parts[i] = url.PathEscape(p)
	}
	return cfg.url + "/" + strings.Join(parts, "/")
}

type webdavResponse struct {
	status int
	body   []byte
}

func webdavRequest(method, urlStr string, headers map[string]string, body []byte, timeout time.Duration, maxBytes int64) (*webdavResponse, error) {
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	curURL := urlStr
	curHeaders := headers
	var cancels []context.CancelFunc
	defer func() {
		for _, c := range cancels {
			c()
		}
	}()
	for redirects := 0; ; redirects++ {
		u, err := url.Parse(curURL)
		if err != nil {
			return nil, fmt.Errorf("WebDAV 地址不合法")
		}
		if u.Scheme != "http" && u.Scheme != "https" {
			return nil, fmt.Errorf("WebDAV 仅支持 http/https")
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		cancels = append(cancels, cancel) // 统一 defer 释放，不遗漏（DS P2-4）
		var bodyReader io.Reader
		if body != nil {
			bodyReader = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, curURL, bodyReader)
		if err != nil {
			return nil, fmt.Errorf("WebDAV 地址不合法")
		}
		for k, v := range curHeaders {
			req.Header.Set(k, v)
		}
		if body != nil {
			req.ContentLength = int64(len(body))
		}
		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() == context.DeadlineExceeded {
				return nil, fmt.Errorf("WebDAV 请求超时")
			}
			return nil, err
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 && resp.Header.Get("Location") != "" {
			loc := resp.Header.Get("Location")
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if redirects >= 5 {
				return nil, fmt.Errorf("WebDAV 重定向次数过多")
			}
			nextURL, err := u.Parse(loc)
			if err != nil {
				return nil, fmt.Errorf("重定向地址无效")
			}
			nextHeaders := curHeaders
			// [安全 v1.4.0] 跨源重定向不携带 Authorization，防凭据泄给第三方
			if nextURL.Scheme+"://"+nextURL.Host != u.Scheme+"://"+u.Host {
				nextHeaders = map[string]string{}
				for k, v := range curHeaders {
					if !strings.EqualFold(k, "Authorization") {
						nextHeaders[k] = v
					}
				}
			}
			curURL = nextURL.String()
			curHeaders = nextHeaders
			continue
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
		resp.Body.Close()
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > maxBytes {
			return nil, fmt.Errorf("响应内容过大")
		}
		return &webdavResponse{status: resp.StatusCode, body: data}, nil
	}
}

func (cfg webdavConfig) headers(extra map[string]string) map[string]string {
	h := map[string]string{}
	for k, v := range extra {
		h[k] = v
	}
	if a := cfg.authHeader(); a != "" {
		h["Authorization"] = a
	}
	return h
}

func webdavEnsureDir(cfg webdavConfig) error {
	if cfg.url == "" {
		return fmt.Errorf("未配置 WebDAV 地址")
	}
	cur := cfg.url
	for _, part := range strings.Split(cfg.remoteDir, "/") {
		if part == "" {
			continue
		}
		cur += "/" + url.PathEscape(part)
		_, _ = webdavRequest("MKCOL", cur, cfg.headers(nil), nil, 12*time.Second, 0)
	}
	return nil
}

func webdavPut(cfg webdavConfig, fileName string, data []byte, contentType string) (string, error) {
	u := cfg.remoteBase() + "/" + url.PathEscape(fileName)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	r, err := webdavRequest("PUT", u, cfg.headers(map[string]string{"Content-Type": contentType}),
		data, 40*time.Second, 0)
	if err != nil {
		return "", err
	}
	if r.status < 200 || r.status >= 300 {
		return "", fmt.Errorf("上传失败（HTTP %d）", r.status)
	}
	return u, nil
}

// 调用方不持有 mu
func webdavSetStatus(ok bool, msg string) {
	mu.Lock()
	defer mu.Unlock()
	s := settings()
	wd := asObj(s["webdav"])
	if wd == nil {
		wd = Obj{}
		s["webdav"] = wd
	}
	if len([]rune(msg)) > 200 {
		msg = string([]rune(msg)[:200])
	}
	wd["lastSyncAt"] = float64(nowMs())
	wd["lastSyncOk"] = ok
	wd["lastSyncMsg"] = msg
	_ = saveDB() // 状态记录落盘失败仅日志（saveDB 内已打印），不影响同步结果
}

var (
	webdavMu      sync.Mutex
	webdavSyncing bool
)

// 调用方持有 mu 时触发（backupDB 内）；内部延迟后在 goroutine 同步
func scheduleWebdavSync() {
	w := asObj(settings()["webdav"])
	if w == nil || w["enabled"] == false || jsStr(w["url"]) == "" {
		return
	}
	go func() {
		time.Sleep(800 * time.Millisecond)
		res := syncLatestToWebDAV(false)
		if !jsTruthy(res["ok"]) && jsStr(res["msg"]) != "正在同步中，请稍候" {
			// 状态已由 syncLatestToWebDAV 记录
		}
	}()
}

// 调用方不持有 mu
func syncLatestToWebDAV(force bool) Obj {
	cfg := currentWebdavConfig()
	if !cfg.enabled || cfg.url == "" {
		return Obj{"ok": false, "msg": "未启用或未配置 WebDAV"}
	}
	webdavMu.Lock()
	if webdavSyncing && !force {
		webdavMu.Unlock()
		return Obj{"ok": false, "msg": "正在同步中，请稍候"}
	}
	webdavSyncing = true
	webdavMu.Unlock()
	defer func() {
		webdavMu.Lock()
		webdavSyncing = false
		webdavMu.Unlock()
	}()

	fail := func(err error) Obj {
		webdavSetStatus(false, err.Error())
		fmt.Fprintln(os.Stderr, "[shop] WebDAV 备份失败:", err.Error())
		return Obj{"ok": false, "msg": err.Error()}
	}
	reDBFile := regexp.MustCompile(`^db-.*\.json$`)
	var files []string
	for _, f := range listBackupNames() {
		if reDBFile.MatchString(f) {
			files = append(files, f)
		}
	}
	if len(files) == 0 {
		return fail(fmt.Errorf("没有可上传的备份文件"))
	}
	stampOf := func(f string) string {
		m := regexp.MustCompile(`(\d{8})(?:-(\d{6}))?`).FindStringSubmatch(f)
		if m == nil {
			return ""
		}
		t := m[2]
		if t == "" {
			t = "000000"
		}
		return m[1] + t
	}
	sort.Slice(files, func(i, j int) bool {
		si, sj := stampOf(files[i]), stampOf(files[j])
		if si != sj {
			return si > sj
		}
		di, dj := 0, 0
		if strings.HasPrefix(files[i], "db-manual-") {
			di = 1
		}
		if strings.HasPrefix(files[j], "db-manual-") {
			dj = 1
		}
		return di < dj
	})
	latest := files[0]
	if err := webdavEnsureDir(cfg); err != nil {
		return fail(err)
	}
	data, err := os.ReadFile(filepath.Join(backupDir(), latest))
	if err != nil {
		return fail(err)
	}
	if _, err := webdavPut(cfg, latest, data, "application/json"); err != nil {
		return fail(err)
	}
	webdavSetStatus(true, latest)
	fmt.Println("[shop] WebDAV 备份成功:", latest)
	return Obj{"ok": true, "msg": "已上传 " + latest, "file": latest}
}

func webdavTestConnection(cfg webdavConfig) error {
	if cfg.url == "" {
		return fmt.Errorf("请填写 WebDAV 地址")
	}
	if err := webdavEnsureDir(cfg); err != nil {
		return err
	}
	probe := "__shop_probe_" + strconv.FormatInt(nowMs(), 10) + ".txt"
	if _, err := webdavPut(cfg, probe, []byte("webdav connectivity test"), "text/plain"); err != nil {
		return err
	}
	_, _ = webdavRequest("DELETE", cfg.remoteBase()+"/"+probe, cfg.headers(nil), nil, 10*time.Second, 0)
	return nil
}

var (
	reDavResponse = regexp.MustCompile(`(?is)<(?:[\w-]+:)?response\b[^>]*>(.*?)</(?:[\w-]+:)?response>`)
	reDavHref     = regexp.MustCompile(`(?is)<(?:[\w-]+:)?href\b[^>]*>(.*?)</(?:[\w-]+:)?href>`)
	reDavSize     = regexp.MustCompile(`(?is)<(?:[\w-]+:)?getcontentlength\b[^>]*>(\d+)</(?:[\w-]+:)?getcontentlength>`)
	reDavModified = regexp.MustCompile(`(?is)<(?:[\w-]+:)?getlastmodified\b[^>]*>(.*?)</(?:[\w-]+:)?getlastmodified>`)
	reDavFile     = regexp.MustCompile(`(?i)^db-.*\.json$`)
	reDavName     = regexp.MustCompile(`(?i)^db-[A-Za-z0-9_.-]+\.json$`)
	reDavStamp    = regexp.MustCompile(`(\d{8})(?:-(\d{6}))?`)
)

// 调用方不持有 mu
func webdavListBackups() ([]any, error) {
	cfg := currentWebdavConfig()
	if cfg.url == "" {
		return nil, fmt.Errorf("未配置 WebDAV 地址")
	}
	r, err := webdavRequest("PROPFIND", cfg.remoteBase()+"/",
		cfg.headers(map[string]string{"Depth": "1"}), nil, 25*time.Second, 0)
	if err != nil {
		return nil, err
	}
	if r.status != 207 && r.status != 200 {
		return nil, fmt.Errorf("列目录失败（HTTP %d）", r.status)
	}
	xml := string(r.body)
	files := []any{}
	for _, m := range reDavResponse.FindAllStringSubmatch(xml, -1) {
		block := m[1]
		hm := reDavHref.FindStringSubmatch(block)
		if hm == nil {
			continue
		}
		href := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(hm[1], "<![CDATA[", ""), "]]>", ""))
		name := href
		if u, err := url.Parse(href); err == nil && u.Path != "" {
			parts := strings.Split(u.Path, "/")
			name = parts[len(parts)-1]
			if dec, err := url.PathUnescape(name); err == nil {
				name = dec
			}
		} else {
			parts := strings.Split(href, "/")
			name = parts[len(parts)-1]
		}
		if !reDavFile.MatchString(name) {
			continue
		}
		var size int64
		if cm := reDavSize.FindStringSubmatch(block); cm != nil {
			size, _ = strconv.ParseInt(cm[1], 10, 64)
		}
		var mtime int64
		if lm := reDavModified.FindStringSubmatch(block); lm != nil {
			s := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(lm[1], "<![CDATA[", ""), "]]>", ""))
			if t, err := http.ParseTime(s); err == nil {
				mtime = t.UnixMilli()
			}
		}
		stamp := ""
		if sm := reDavStamp.FindStringSubmatch(name); sm != nil {
			t := sm[2]
			if t == "" {
				t = "000000"
			}
			stamp = sm[1] + t
		}
		files = append(files, Obj{"name": name, "size": size, "mtime": mtime, "stamp": stamp})
	}
	sort.Slice(files, func(i, j int) bool {
		a, b := files[i].(Obj), files[j].(Obj)
		am, bm := a["mtime"].(int64), b["mtime"].(int64)
		if am != 0 && bm != 0 && am != bm {
			return am > bm
		}
		return a["stamp"].(string) > b["stamp"].(string)
	})
	return files, nil
}

// 调用方不持有 mu
func webdavDownloadBackup(name string) ([]byte, error) {
	cfg := currentWebdavConfig()
	if cfg.url == "" {
		return nil, fmt.Errorf("未配置 WebDAV 地址")
	}
	if !reDavName.MatchString(name) {
		return nil, fmt.Errorf("备份文件名不合法")
	}
	u := cfg.remoteBase() + "/" + url.PathEscape(name)
	r, err := webdavRequest("GET", u, cfg.headers(nil), nil, 90*time.Second, 100*1024*1024)
	if err != nil {
		return nil, err
	}
	if r.status < 200 || r.status >= 300 {
		return nil, fmt.Errorf("下载失败（HTTP %d）", r.status)
	}
	return r.body, nil
}
