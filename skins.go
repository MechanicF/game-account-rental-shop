package main

// 皮肤图鉴：红皮（干员皮肤）/刀皮（近战）可选范围，数据源 Relink 藏品/皮肤图鉴
// GET /api/v1/df/object/collection。data/skins.json 运行时热加载，内嵌兜底。

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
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

var rareRank = map[string]int{"至臻": 0, "红": 1, "传说": 2, "传说典藏": 2, "史诗": 3, "史诗典藏": 3, "橙": 4, "紫": 5, "蓝": 6, "绿": 7}

// fetchSkinsCatalog 拉 Relink 图鉴全量并分类（红皮=干员皮肤，刀皮=近战），写 data/skins.json
func fetchSkinsCatalog(apiKey string) (Obj, error) {
	red, dagger := []any{}, []any{}
	page := 1
	for {
		d, err := relinkGET(apiKey, fmt.Sprintf("/api/v1/df/object/collection?page=%d&limit=2000", page), "")
		if err != nil {
			return nil, err
		}
		list := asArr(d["list"])
		for _, it := range list {
			x := asObj(it)
			if x == nil {
				continue
			}
			item := Obj{"name": jsStr(x["name"]), "rare": jsStr(x["rare"]), "id": x["id"]}
			switch jsStr(x["type"]) {
			case "干员皮肤":
				red = append(red, item)
			case "近战":
				dagger = append(dagger, item)
			}
		}
		total := int(jsNum(d["total"]))
		if len(list) == 0 || page*2000 >= total {
			break
		}
		page++
	}
	sortSkins := func(a []any) {
		sort.Slice(a, func(i, j int) bool {
			ri, rj := rareRank[jsStr(asObj(a[i])["rare"])], rareRank[jsStr(asObj(a[j])["rare"])]
			if ri != rj {
				return ri < rj
			}
			return jsStr(asObj(a[i])["name"]) < jsStr(asObj(a[j])["name"])
		})
	}
	// 合并现有图鉴（种子补全/手输扩充只增不减，Relink 图鉴不全不能冲掉）
	merge := func(dst []any, key string) []any {
		seen := map[string]bool{}
		for _, it := range dst {
			seen[jsStr(asObj(it)["name"])] = true
		}
		for _, it := range asArr(skinsData()[key]) {
			n := jsStr(asObj(it)["name"])
			if n != "" && n != "战术匕首" && !seen[n] {
				dst = append(dst, it)
				seen[n] = true
			}
		}
		return dst
	}
	red = merge(red, "redSkins")
	dagger = merge(dagger, "daggerSkins")
	sortSkins(red)
	sortSkins(dagger)
	cat := Obj{
		"updatedAt":   time.Now().Format(time.RFC3339),
		"source":      "Relink 藏品/皮肤图鉴 + 本地种子合并（只增不减）",
		"redSkins":    red,
		"daggerSkins": dagger,
	}
	b, _ := json.MarshalIndent(cat, "", " ")
	dir := filepath.Join(baseDir, "data")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("写入图鉴失败")
	}
	tmp := filepath.Join(dir, "skins.json.tmp")
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return nil, fmt.Errorf("写入图鉴失败")
	}
	if err := os.Rename(tmp, filepath.Join(dir, "skins.json")); err != nil {
		return nil, fmt.Errorf("写入图鉴失败")
	}
	skinsMu.Lock()
	skinsCache, skinsMtime = nil, time.Time{}
	skinsMu.Unlock()
	return cat, nil
}
