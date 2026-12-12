# 个人 Bluesky MCP

通过自己的 agent 浏览 Bluesky 时间线，查看账号和作者动态，搜索帖子，阅读讨论串，以及公开发布文字或回复。时间线、作者动态和搜索结果支持翻页，发帖工具返回 Bluesky 帖子链接。

Worker 使用 Streamable HTTP。OAuth 状态放在 Cloudflare KV。ChatGPT 和 Claude 网页版通过 OAuth 连接，授权页要求你的个人连接码。Claude Code、Grok、Codex、Cursor 以及其他远程客户端使用另一个访问令牌，放在 `Authorization: Bearer` 里。Worker 用 Cloudflare Secrets 中的 Bluesky 应用密码访问固定账号。旋转个人连接码会使已有的 OAuth 授权失效；旋转访问令牌只会使 bearer 客户端失效。

逐步安装、部署和连接都以仓库根目录的 [`SKILL.md`](SKILL.md) 为准。下面的手动步骤是同一流程的简表。

## 用 agent 安装

把这一份技能交给 agent，它会带你做完安装、部署，并连上你正在用的客户端。不要把应用密码、个人连接码或访问令牌粘贴进对话。

仓库公开、并且维护者已经打好 `v0.1.0` 标签之后，运行：

```sh
curl -fsSL -o SKILL.md https://raw.githubusercontent.com/DayuGuo/Bluesky-MCP/v0.1.0/SKILL.md
```

仓库还是私有的，或者上面的地址返回 404 时，先在本机执行 `gh auth login`，再运行：

```sh
gh api -H "Accept: application/vnd.github.raw" "/repos/DayuGuo/Bluesky-MCP/contents/SKILL.md?ref=v0.1.0" > SKILL.md
```

然后任选一种：

- Claude Code：放到 `~/.claude/skills/personal-bluesky-mcp/SKILL.md`
- Codex：放到 `~/.agents/skills/personal-bluesky-mcp/SKILL.md`
- 其他对话：打开 `SKILL.md`，全文复制到聊天里，并写一句「请按这份技能带我安装、部署并连上 Bluesky MCP」

技能会克隆标签 `v0.1.0`，不会跟着 `main` 走。

## 手动部署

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

3. 从 [Bluesky 应用密码设置](https://bsky.app/settings/app-passwords) 新建一个应用密码，保留默认的私信访问设置。在本机生成两个不同的随机串，分别当作个人连接码和访问令牌，保存到密码管理器。不要把它们贴进聊天或写进文件。再用 Wrangler 的交互提示把这些值存入 Cloudflare Secrets。提示不会回显，不要用 `echo` 管道传入。

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   pnpm exec wrangler secret put OWNER_CODE --config wrangler.local.jsonc
   pnpm exec wrangler secret put MCP_ACCESS_TOKEN --config wrangler.local.jsonc
   pnpm exec wrangler secret put BLUESKY_IDENTIFIER --config wrangler.local.jsonc
   pnpm exec wrangler secret put BLUESKY_APP_PASSWORD --config wrangler.local.jsonc
   ```

   `BLUESKY_IDENTIFIER` 填 handle 或 DID。建议填 DID，让 Worker 在 Bluesky handle 变更后仍绑定同一账号。自托管 PDS 可另外设置 `BLUESKY_PDS`，值为其 HTTPS 根地址。

4. 在 `wrangler.local.jsonc` 的 `vars.PUBLIC_ORIGIN` 中填入首次部署返回的 Worker 根地址，例如 `https://bluesky-mcp.example.workers.dev`。不要带路径。末尾的斜杠可以保留。再次运行 `pnpm run deploy`。访问根地址看到 `"status": "ready"` 后即可连接。连接地址是根地址加 `/mcp`。

## 连接客户端

各客户端的点击路径、该不该自己加 `Bearer`、以及不能使用的 OAuth 回调，都写在 [`SKILL.md`](SKILL.md) 里。ChatGPT 和 Claude 网页版走 OAuth，授权页输入个人连接码。其余客户端使用访问令牌。

### ChatGPT 网页版

当前说明见 [OpenAI 帮助中心](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。不需要先打开 Developer Mode。自定义 MCP 面向 ChatGPT Business、Enterprise 和 Edu 的网页版，工作区权限仍然有效。

1. 打开 [ChatGPT Plugins](https://chatgpt.com/plugins)，选择 **+ → Add custom MCP server**。名称填 **Bluesky**，连接地址填 Worker 根地址加 `/mcp`。
2. 认证选 **OAuth** 和 **Dynamic Client Registration (DCR)**。不要选 CIMD。客户端 ID 和密钥留空。勾选风险确认后创建插件。在授权页输入个人连接码。
3. 在聊天里选择这个插件，试一句「读我的 Bluesky 关注时间线，列出最近 5 条并附链接」。需要发帖时，明确说出要发布的正文。

发帖工具需要支持完整 MCP 读写能力的套餐和工作区权限。
