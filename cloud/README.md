# GuGod 云存档

## 本地测试

从仓库根目录执行。使用 Node.js 24 运行单测，Wrangler 4.173.1 可运行本地 D1 和 Worker。

```sh
node --test
npx wrangler@4.173.1 d1 execute gugod-saves --config cloud/wrangler.jsonc --local --file cloud/schema.sql
npx wrangler@4.173.1 dev --local --config cloud/wrangler.jsonc --ip 127.0.0.1 --port 8787 --var APP_ORIGIN:http://127.0.0.1:8931
```

另开本机静态服务，例如 `python -m http.server 8931 --bind 127.0.0.1`。打开 http://127.0.0.1:8931/ ，此来源只访问本机 8787 的测试库。

## 发布

正式站点 `https://guinngs.github.io/GuGod/` 使用 `https://gugod-saves.guinngs.workers.dev`，绑定 D1 的 `gugod-saves` 库。更新前用 `wrangler whoami` 和 `wrangler d1 list` 核对当前账户和 `cloud/wrangler.jsonc` 中的数据库 ID。同名数据库可能属于不同账户。不要把任何令牌、玩家口令或本地 D1 文件加入 Git。

已有库只更新服务时执行 `wrangler deploy --config cloud/wrangler.jsonc`。在新账户首次部署时，先通过 Cloudflare 官方登录页授权 Wrangler，创建数据库，再将返回的 `database_id` 填入配置并初始化表。

```sh
wrangler d1 create gugod-saves --location apac --no-update-config
wrangler d1 execute gugod-saves --config cloud/wrangler.jsonc --remote --file cloud/schema.sql
wrangler deploy --config cloud/wrangler.jsonc
```

部署后核对 `cloud-save.js` 的生产地址，保留本机分支。先用临时训练档完成创建、跨设备接续、冲突、换 Key 和退出验证，再更新 Pages。变更游戏域名时，同步更新 `APP_ORIGIN`、前端来源判断和身份卡链接。

## 数据与故障处理

- 玩家主动连接后才传输游戏数据。Key 由浏览器随机生成，使用 Authorization 请求头。D1 保存 SHA-256 摘要，训练数据按玩家分别存储。服务使用 HTTPS，存档内容没有做端到端加密。
- 登录期间 IndexedDB 保存当前登录凭据、待同步快照和复盘缓存。扫码凭据放在 URL 片段，进入游戏后立即移除，需确认连接。
- 普通退出会移除 Key，留下账户编号、进度和复盘以便离线续练。重连先由服务端验证 Key，再根据账户编号取回对应的离线副本。独立本机档仅在玩家确认后合并。公用设备请等同步完成后使用「退出并移除副本」。
- profiles 存当前账户和对局以及历史对局索引，rounds 按玩家和 UUID 保存单局内容。先分批上传对局，再原子更新索引及版本，未上传完整的索引不能提交。单局和进度快照各自上限 1,500,000 字节。取消上传的孤立记录可能需要后续清理。
- 重连时按对局 UUID 合并历史。与上次同步的快照比较，只有一端推进就沿用该端的资金和对局。两端都推进时由玩家选择。合并前的另一份进度保存在当前浏览器，可下载或恢复。切换前请保留所需备份。
- 409 表示快照版本已变化或引用缺失。401 通常为错误或已更换的 Key。429 会退避重试。
- 观察 Workers 与 D1 使用量。速率限制面向单个网络地址，CORS 只限制浏览器来源，无法阻止所有滥用。
