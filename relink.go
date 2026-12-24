package main

// Relink（relink.wiki）扫码核实：店主在后台扫 QQ/微信二维码，拉取哈夫币/角色皮/刀皮自动填表。
// 安全边界：API Key 只存 settings（脱敏导出剔除、不下发前台）；frameworkToken 只存服务端内存、
// 5 分钟过期、用完即删，绝不给前端、不落盘、不记日志。公开接口按 IP 限流防刷积分；
// 核实结果存服务端 session，自助上架提交时由服务端写入标记，防前端伪造。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

func relinkBase() string {
	if v := strings.TrimRight(os.Getenv("RELINK_BASE_URL"), "/"); v != "" {
		return v
	}
	return "https://relink.wiki"
}

var relinkHTTP = &http.Client{Timeout: 20 * time.Second}

// relinkGET 调 Relink REST，返回 data 对象；错误转中文提示（402 积分不足等透传）
func relinkGET(apiKey, path, frameworkToken string) (Obj, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", relinkBase()+path, nil)
	if err != nil {
		return nil, fmt.Errorf("请求构造失败")
	}
	req.Header.Set("X-API-Key", apiKey)
	if frameworkToken != "" {
		req.Header.Set("X-Framework-Token", frameworkToken)
	}
	resp, err := relinkHTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("连接 Relink 失败，请稍后重试")
	}
	defer resp.Body.Close()
	buf, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	var env Obj
	_ = json.Unmarshal(buf, &env)
	msg := jsStr(env["message"])
	if msg == "" {
		msg = jsStr(env["msg"])
	}
	if resp.StatusCode == 402 {
		return nil, fmt.Errorf("Relink 积分不足，请到 relink.wiki 签到或充值后再试")
	}
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return nil, fmt.Errorf("Relink API Key 无效或无权限，请检查后台设置")
	}
	if resp.StatusCode != 200 {
		if msg != "" {
			return nil, fmt.Errorf("Relink 返回错误：%s", msg)
		}
		return nil, fmt.Errorf("Relink 返回错误（HTTP %d）", resp.StatusCode)
	}
	if c, ok := env["code"]; ok && jsNum(c) != 0 {
		if msg != "" {
			return nil, fmt.Errorf("Relink 返回错误：%s", msg)
		}
		return nil, fmt.Errorf("Relink 返回错误（code %v）", c)
	}
	if d := asObj(env["data"]); d != nil {
		return d, nil
	}
	return env, nil
}

/* ---------------- 扫码会话（内存） ---------------- */

type relinkSession struct {
	token   string // frameworkToken，仅内存
	channel string
	exp     int64
	result  Obj // 核实成功后的结果（服务端保管，防前端伪造已核实标记）
}

var (
	relinkMu       sync.Mutex
	relinkSessions = map[string]*relinkSession{}
)

func relinkPruneLocked() {
	now := nowMs()
	for k, v := range relinkSessions {
		if v.exp < now {
			delete(relinkSessions, k)
		}
	}
}

func relinkNewSession(token, channel string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	id := hex.EncodeToString(b)
	relinkMu.Lock()
	relinkPruneLocked()
	relinkSessions[id] = &relinkSession{token: token, channel: channel, exp: nowMs() + 5*60*1000}
	relinkMu.Unlock()
	return id
}

func relinkGetSession(id string) *relinkSession {
	relinkMu.Lock()
	defer relinkMu.Unlock()
	relinkPruneLocked()
	return relinkSessions[id]
}

func relinkDropSession(id string) {
	relinkMu.Lock()
	delete(relinkSessions, id)
	relinkMu.Unlock()
}

// relinkStoreResult 核实成功后把结果存回 session 并延长有效期（供自助上架提交时绑定），token 立即清除
func relinkStoreResult(id string, result Obj) {
	relinkMu.Lock()
	if s := relinkSessions[id]; s != nil {
		s.result = result
		s.token = ""
		s.exp = nowMs() + 30*60*1000
	}
	relinkMu.Unlock()
}

// relinkTakeResult 取出并销毁 session 的核实结果（一次性）
func relinkTakeResult(id string) Obj {
	relinkMu.Lock()
	defer relinkMu.Unlock()
	relinkPruneLocked()
	s := relinkSessions[id]
	if s == nil || s.result == nil {
		return nil
	}
	delete(relinkSessions, id)
	return s.result
}

/* ---------------- 容错解析核实数据 ---------------- */

// dig 按路径逐层取 Obj，任一层缺失返回 nil
func dig(o Obj, keys ...string) Obj {
	cur := o
	for _, k := range keys {
		if cur == nil {
			return nil
		}
		cur = asObj(cur[k])
	}
	return cur
}

func firstStr(o Obj, keys ...string) string {
	for _, k := range keys {
		if o != nil {
			if s := strings.TrimSpace(jsStr(o[k])); s != "" {
				return s
			}
		}
	}
	return ""
}

// skinList 从 collection 分类里取皮肤清单（容错：list/total 结构或直接数组）
func skinList(collection Obj, cat string) ([]any, int) {
	if collection == nil {
		return []any{}, 0
	}
	node := collection[cat]
	var list []any
	total := 0
	if o := asObj(node); o != nil {
		list = asArr(o["list"])
		total = int(jsNum(o["total"]))
	} else if a := asArr(node); a != nil {
		list = a
	}
	if total == 0 {
		total = len(list)
	}
	out := []any{}
	seen := map[string]bool{}
	for _, item := range list {
		x := asObj(item)
		if x == nil {
			continue
		}
		name := firstStr(x, "name", "gameName", "objectName")
		if name == "" || strings.HasPrefix(name, "LOC_") || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, Obj{
			"name":  name,
			"grade": int(jsNum(x["grade"])),
			"pic":   firstStr(x, "originalPic", "prePic", "pic"),
		})
	}
	return out, total
}

// parseRelinkVerify 合并 assets + personalinfo 两个响应（结构容错，多路径取值）
func parseRelinkVerify(assets, info Obj) Obj {
	collection := dig(assets, "collection")
	if collection == nil {
		collection = dig(assets, "data", "collection")
	}
	operatorSkins, _ := skinList(collection, "operator")
	daggerSkins, _ := skinList(collection, "dagger")
	_, gunTotal := skinList(collection, "gun")

	role := dig(info, "roleInfo")
	if role == nil {
		role = dig(info, "data", "roleInfo")
	}
	career := dig(info, "data", "careerData")
	if career == nil {
		career = dig(info, "careerData")
	}
	coinsStr := firstStr(role, "hafcoinnum", "hafCoinNum", "coins")
	coins, _ := strconv.ParseInt(strings.TrimSpace(coinsStr), 10, 64)
	level, _ := strconv.Atoi(firstStr(role, "level"))
	rankpoint, _ := strconv.Atoi(firstStr(career, "rankpoint", "rankPoint"))
	banned := firstStr(role, "isbanuser", "isBanUser") == "1"
	return Obj{
		"ok":            true,
		"nickname":      firstStr(role, "charac_name", "nickname", "name"),
		"coins":         coins,
		"level":         level,
		"rankpoint":     rankpoint,
		"banned":        banned,
		"operatorSkins": operatorSkins,
		"daggerSkins":   daggerSkins,
		"gunSkinTotal":  gunTotal,
		"verifiedAt":    float64(nowMs()),
	}
}
