# 各让一步 · FairSpot

> 高德探图者大赛 V2 · 形式 B 参赛作品
>
> 输入 2–3 个地址 → 高德地理编码 + POI 周边搜索 + 路径规划 → 找出对所有人都公平的见面点。

## 在线体验

https://723827783-stack.github.io/fairspot/

## 它是怎么算的

1. **地理编码** `/v3/geocode/geo`：把每个地址变成经纬度。
2. **找候选去处** `/v3/place/around`：取所有人坐标的质心，按高德 POI 类型码分别找 2 公里内的咖啡厅（050500）、公园（110101）、餐厅（050100）、商场（060100），每类取最近 2 个、过滤住宅类，最多 8 个候选。
3. **分别算路** `/v3/direction/{driving|bicycling|walking}`：对每个候选人，分别算从每个人出发的耗时。
4. **公平度** `= 100 × (1 − (max − min) / max)`：所有人耗时一样 = 100。
5. **排序**：公平度高的优先；同分时平均耗时短的优先 → 第 1 名即「最公平的见面点」。
6. **静态地图** `/v3/staticmap`：A/B/C 蓝粉紫 + W 绿色标记。

## 两种运行形态

| 形态 | 入口 | 说明 |
|---|---|---|
| 纯前端版（在线） | `index.html`（本仓库根目录 = GitHub Pages 部署版） | 浏览器直接调用高德 Web 服务 REST API（已确认 CORS 可用），约 15–40 秒出结果 |
| 后端代理版 | `server.js` + `public/index.html` | KEY 只存服务端 `~/.config/amap/key_web`；提供 `/api/meet`、`/api/health`、`/api/staticmap`；串行节流 + 缓存 + CUQPS 重试 |

## 本地跑后端版

```bash
node server.js          # 默认 8787
# 打开 http://localhost:8787/?a=杭州市拱墅区武林路&a=杭州市滨江区江南大道&mode=driving
```

## 目录

- `index.html` — 纯前端演示版（GitHub Pages 部署的就是它）
- `static_index.html` — 同上（源文件）
- `server.js` / `public/index.html` — 后端代理版
- `PLAN.md` — 方案文档（与提交给大赛的版本对应）

## 边界

公平度只算「路上花的时间对等」，不含预算 / 口味 / 关系等私人因素，不构成最终决策依据；所有距离与耗时实时来自高德开放平台 Web 服务 API。
