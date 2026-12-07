# 个人 Bluesky MCP

通过 ChatGPT 网页版浏览自己的 Bluesky 时间线，查看账号和作者动态，搜索帖子，阅读讨论串，以及公开发布文字或回复。时间线、作者动态和搜索结果支持翻页，发帖工具返回 Bluesky 帖子链接。

Worker 沿用 NeoDB MCP 的 Streamable HTTP、Cloudflare OAuth Provider 和 KV 模式。ChatGPT 通过 OAuth 连接，授权页要求你的个人连接码。Worker 使用 Cloudflare Secrets 中的 Bluesky 应用密码访问固定账号。旋转个人连接码会使现有 OAuth 授权失效。

## 部署

1. 使用 Node.js 24 和 pnpm 11.25.0。在此目录运行以下命令。测试在本地运行，OAuth 和发帖测试使用模拟数据。

   ```sh
   pnpm install --frozen-lockfile
   pnpm test
   ```

2. 首次部署时，把通用配置复制到 Git 忽略的 `wrangler.local.jsonc`。如果 Cloudflare 账户里已有同名 Worker，先在本地配置里为新部署选一个独立名称。

   ```sh
   test -e wrangler.local.jsonc || cp wrangler.jsonc wrangler.local.jsonc
   ```

   登录 Wrangler，创建专用的 OAuth KV 并部署。KV ID 会写入本地配置。

   ```sh
   pnpm exec wrangler login
   pnpm exec wrangler kv namespace create bluesky-mcp-oauth-kv \
     --binding OAUTH_KV --update-config --config wrangler.local.jsonc
   pnpm run deploy
   ```

3. 从 [Bluesky 应用密码设置](https://bsky.app/settings/app-passwords) 新建一个应用密码，保留默认的私信访问设置。在本机生成个人连接码并保存到密码管理器，再用 Wrangler 的交互提示把这三个值存入 Cloudflare Secrets。

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   pnpm exec wrangler secret put OWNER_CODE --config wrangler.local.jsonc
   pnpm exec wrangler secret put BLUESKY_IDENTIFIER --config wrangler.local.jsonc
   pnpm exec wrangler secret put BLUESKY_APP_PASSWORD --config wrangler.local.jsonc
   ```

   `BLUESKY_IDENTIFIER` 填 handle 或 DID。建议填 DID，让 Worker 在 Bluesky handle 变更后仍绑定同一账号。自托管 PDS 可另外设置 `BLUESKY_PDS`，值为其 HTTPS 根地址。

4. 在 `wrangler.local.jsonc` 的 `vars.PUBLIC_ORIGIN` 中填入首次部署返回的 Worker 根地址，例如 `https://bluesky-mcp.example.workers.dev`。再次运行 `pnpm run deploy`。访问根地址看到 `ready` 后即可连接。

## 连接 ChatGPT 网页版

1. 在 [ChatGPT Plugins](https://chatgpt.com/plugins) 选择 **+ → Add custom MCP server**。名称填 **Bluesky**，连接地址填 Worker 根地址加 `/mcp`。
2. 选择 **OAuth** 和 **Dynamic Client Registration (DCR)**，客户端 ID 和密钥留空。将插件装到自己的账户。在 Worker 的授权页输入个人连接码。
3. 在聊天里选择 `@Bluesky`，试一句「读我的 Bluesky 关注时间线，列出最近 5 条并附链接」。需要发帖时，明确告诉 ChatGPT 要发布的正文。

ChatGPT 网页版的发帖工具需要支持完整 MCP 读写能力的套餐和工作区权限。 [OpenAI 接入说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
