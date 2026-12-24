package main

// 皮肤图鉴：红皮（干员皮肤）/刀皮（近战）可选范围，本地种子 data/skins.json，
// 运行时热加载（改文件即生效），内嵌兜底。图鉴未收录的新皮肤可在表单中手动输入追加。

import (
	_ "embed"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

//go:embed data/skins.json
var skinsEmbed []byte

var (
	skinsMu    sync.Mutex
	skinsCache Obj
	skinsMtime time.Time
)

func skinsData() Obj {
	skinsMu.Lock()
	defer skinsMu.Unlock()
	f := filepath.Join(baseDir, "data", "skins.json")
	if st, err := os.Stat(f); err == nil && (skinsCache == nil || !st.ModTime().Equal(skinsMtime)) {
		if b, err := os.ReadFile(f); err == nil {
			var o Obj
			if json.Unmarshal(b, &o) == nil && o["redSkins"] != nil {
				skinsCache, skinsMtime = o, st.ModTime()
			}
		}
	}
	if skinsCache == nil {
		var o Obj
		_ = json.Unmarshal(skinsEmbed, &o)
		skinsCache = o
	}
	out := Obj{"ok": true}
	for k, v := range skinsCache {
		out[k] = v
	}
	return out
}
