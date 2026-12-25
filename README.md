# Feishu Bridge (`/Users/pengzhan/xingchenghaoyu/feishu`)

用于连接、实时监听与操作飞书（Lark/Feishu）的独立 TypeScript 项目，包含三部分能力：

1. **实时事件监听（WebSocket 长连接）**：基于官方 `@larksuiteoapi/node-sdk` 的 `WSClient`，无需公网 IP 或域名即可监听群聊/单聊消息、表情回应、机器人入群/退群等事件，自动去重并写入 `data/events.jsonl`。
2. **命令行与代码操作（CLI + SDK）**：支持健康检查、查群/拉消息、发文本/卡片消息、回复、贴表情、读写云文档、查知识库、读写多维表格，以及调用任意飞书 OpenAPI。
3. **Antigravity MCP 集成**：内置官方 `@larksuiteoapi/lark-mcp` 及统一启动脚本 `scripts/run-mcp.sh`，复用同一份 `.env` 凭证接入 Antigravity。
4. **@我 / 私聊自动建飞书待办（用户身份常驻轮询）**：以个人 OAuth 身份每 30 秒扫描群聊 @我与私聊消息，自动创建并指派给自己的飞书待办（**只建待办，不回复任何人、不修改任何消息**），具备 SQLite 本地记账 + Task V2 `client_token` 双层去重。

---

## 目录结构

```text
.
├── .env                        # 本地凭证配置（已 gitignore，权限 600）
├── .env.example                # 环境变量模板
├── scripts/
│   ├── run-mcp.sh                        # Antigravity MCP 启动脚本（读取 .env 并自动注入 Node PATH）
│   ├── login-mcp.sh                      # MCP 用户身份（OAuth）浏览器授权登录脚本
│   └── com.feishu.at-me-todo.plist.example # macOS launchd 常驻服务配置模板
├── src/
│   ├── config.ts                         # 环境变量加载与校验
│   ├── client.ts                         # Client / WSClient / EventDispatcher 工厂
│   ├── operations.ts                     # 高层业务操作封装（IM / Docx / Wiki / Bitable / 通用 API）
│   ├── listener.ts                       # WebSocket 长连接实时监听服务
│   ├── store.ts                          # 事件去重与 JSONL 落盘查询
│   ├── cli.ts                            # CLI 命令入口
│   ├── index.ts                          # 模块统一导出
│   ├── atMeTodo/                         # @我 / 私聊自动建飞书待办模块
│   │   ├── oauth.ts                      # OAuth 2.0 PKCE 授权与自动刷新（data/token.json）
│   │   ├── seenStore.ts                  # SQLite 持久化去重库（data/seen.db）
│   │   ├── summarizer.ts                 # 标题提炼、描述构建与 client_token 派生
│   │   ├── service.ts                    # 轮询扫描、双搜索接口兜底、Task V2 建待办与 run.log
│   │   └── cli.ts                        # atme 子命令入口
│   └── handlers/
│       └── messageHandler.ts             # 消息内容解析与自定义处理钩子
└── tests/
    └── core.test.ts            # 核心逻辑单元测试
```

---

## 快速开始

> 本机 Node 位于 `/Users/pengzhan/.nvm/versions/node/v26.14.0/bin`，运行命令前请先将该目录加入 `PATH`（或在 `~/.zshrc` 中持久化）。

```bash
export PATH="/Users/pengzhan/.nvm/versions/node/v26.14.0/bin:$PATH"
cd /Users/pengzhan/xingchenghaoyu/feishu
```

### 1. 检查连接状态

```bash
npm run health
```

### 2. 启动实时事件监听（WebSocket 长连接）

先做一次长连接握手自检：

```bash
npx tsx src/listener.ts --check
```

确认无误后，常驻启动监听服务：

```bash
npm run listen
```

- 收到的所有事件会实时打印到终端，并追加保存到 `data/events.jsonl`。
- 如果希望收到 `ping` 或 `/ping` 时机器人自动回复 `pong`，将 `.env` 中的 `FEISHU_AUTO_REPLY_PING=true` 后重启监听即可。
- 如需自定义收到消息后的业务逻辑（自动回复、转发给 AI、触发脚本等），直接编辑 `src/handlers/messageHandler.ts` 中的 `handleIncomingMessage`。

#### 飞书开放平台事件订阅检查清单

要让监听服务收到实际消息事件，请在飞书开放平台应用后台确认：
1. **事件与回调 → 事件配置**：订阅方式选择 **「使用长连接接收事件」**（需先启动 `npm run listen` 让长连接在线后再点保存）。
2. 添加需要监听的事件，常用事件包括：
   - `im.message.receive_v1`（接收消息）
   - `im.message.reaction.created_v1`（新增表情回应）
   - `im.chat.member.bot.added_v1`（机器人进群）
3. **权限管理**：开通对应事件所需权限（如 `im:message`、`im:message.group_at_msg`、`im:message.p2p_msg` 等）并**发布新版本**。

---

### 3. 命令行操作飞书

查看完整命令帮助：

```bash
npm run cli -- help
```

常用示例：

```bash
# 查看监听到的最近 20 条事件（可用于获取 chat_id / message_id / open_id）
npm run cli -- events --limit 20

# 列出机器人所在群聊
npm run cli -- chats

# 拉取指定群聊历史消息
npm run cli -- messages --chat-id oc_xxxxxxxx --limit 20

# 发送文本消息（支持 chat_id / open_id / user_id / union_id / email）
npm run cli -- send --to oc_xxxxxxxx --text "你好，来自 feishu-bridge"
npm run cli -- send --to ou_xxxxxxxx --to-type open_id --text "单聊测试消息"

# 回复指定消息 / 贴表情
npm run cli -- reply --message-id om_xxxxxxxx --text "收到"
npm run cli -- react --message-id om_xxxxxxxx --emoji THUMBSUP

# 读写云文档
npm run cli -- doc-read --doc-id doxcnxxxxxxxx
npm run cli -- doc-create --title "测试文档"

# 知识库与多维表格
npm run cli -- wiki-spaces
npm run cli -- bitable-tables --app-token bascnxxxxxxxx
npm run cli -- bitable-records --app-token bascnxxxxxxxx --table-id tblxxxxxxxx

# 直接调用任意飞书 OpenAPI
npm run cli -- api --method GET --url /open-apis/bot/v3/info
```

---

### 4. Antigravity MCP 集成

本项目已通过 `agy mcp add` 将 `lark-mcp` 注册到 `~/.gemini/config/mcp_config.json`，启动入口指向 `scripts/run-mcp.sh`（自动加载 `.env`）。

- 默认以 `FEISHU_MCP_TOKEN_MODE=tenant_access_token`（应用/机器人身份）运行。
- 如需以**个人用户身份（OAuth）**访问自己的私人文档或未拉机器人的群聊：
  1. 在飞书开放平台 **安全设置 → 重定向 URL** 添加 `http://localhost:3000/callback`，开通 `offline_access` 及所需用户身份权限并发布。
  2. 在终端执行授权登录：
     ```bash
     npm run mcp:login
     ```
  3. 将 `.env` 中的 `FEISHU_MCP_TOKEN_MODE` 改为 `user_access_token`（或 `auto`），然后执行 `agy server restart` 或新开会话生效。

---

### 5. @我 / 私聊自动建飞书待办（`at-me-todo`）

别人在群里 @ 你、或私聊你，自动创建一条飞书待办并指派给你本人。**只建待办，不回复任何人、不修改任何消息、不添加发送人为协作者。**

#### 开放平台前置配置

1. **安全设置 → 重定向 URL**：添加 `http://127.0.0.1:8848/callback`（如修改了 `FEISHU_AT_ME_REDIRECT_PORT` 请同步修改）。
2. **权限管理（申请用户身份权限并发布版本、审批通过）**：
   - `im:message` 或 `im:message:readonly`（读取/搜索消息）
   - `search:message`（若租户需走 `search/v2/message` 回退时建议一并开通）
   - `task:task:write`（创建待办）
   - `offline_access`（获取 `refresh_token`，否则 2 小时失效）

#### 授权、干跑与常驻

```bash
export PATH="/Users/pengzhan/.nvm/versions/node/v26.14.0/bin:$PATH"
cd /Users/pengzhan/xingchenghaoyu/feishu

# 1. 首次浏览器 OAuth 授权（自动保存 data/token.json 与 open_id）
npm run atme:auth

# 2. 查看授权状态与去重库统计
npm run atme:status

# 3. 务必先干跑验证（只打印命中消息和建议标题，不建待办、不写 seen.db）
npm run atme:dry-run
# 如需扩大时间窗口排查，可指定回溯秒数：
npm run atme:dry-run -- --lookback 3600

# 4. 确认命中无误后，正式单次执行或常驻运行（每 30 秒扫描一次）
npm run atme:once
npm run atme:run
```

#### 去重与日志

- **双层去重**：本地 SQLite（`data/seen.db`）按 `message_id` 持久化记账 + 服务端 Task V2 `client_token`（由 `message_id` 确定性派生 UUID）幂等。
- **运行日志**：所有命中、创建（`✅`）与失败（`❌`）均写入 `data/run.log`。
- **macOS `launchd` 开机常驻**：先运行 `npm run build`，参考 `scripts/com.feishu.at-me-todo.plist.example` 复制到 `~/Library/LaunchAgents/com.feishu.at-me-todo.plist`，然后执行：
  ```bash
  launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.feishu.at-me-todo.plist
  ```

---

### 6. 待办监听与原群机器人自动引用回复（`task-watch`）

监听你个人「我负责的」群聊来源待办（复用个人 OAuth 凭证，不占用机器人 WebSocket 长连接），**仅针对机器人已加入的群**支持两种自动引用回复原消息触发：

1. **新群聊待办自动回执**：监听到新待办且机器人在该群内时，自动以机器人身份引用原消息回复固定模板（默认：`已收到，已加入梁鹏展的待办跟进`）。首次启动自动建立基线，**不会给历史旧待办刷屏**。
2. **点击「完成任务」自动引用回复原群**：在飞书里勾选完成待办且机器人在该群内时，自动引用原消息回复完成话术（默认：`该事项已处理完成，请查收`）；若此前已通过 `/done` 评论回复过则自动去重跳过，且首次启用自动跳过历史已完成待办。
3. **待办评论指令回复**（仅响应你本人发出的评论）：
   - `/reply <自定义内容>` 或 `/回复 <自定义内容>`：机器人去原群引用回复自定义内容；若本待办上方「附件」区有尚未发送的图片，会自动下载并上传至飞书 IM，以**富文本（图文混排）**一并引用回复原群；
   - `/reply-img [内容]` 或 `/回复图 [内容]`：强制带待办「附件」区图片引用回复原群（未检测到图片附件时拦截并在待办内提醒）；
   - `/done`、`/完成` 或无参数 `/reply`：无待办图片附件时回复固定完成话术（默认：`该事项已处理完成，请查收`）；若有待办图片附件，无参数 `/reply` 仅发纯图；
   - `/ack` 或 `/回执`：手动触发机器人引用回复收到回执模板；
   - `/dm [自定义内容]` 或 `/私聊 [自定义内容]`：由机器人附带待办来源上下文，单独私聊通知原消息发送人（同样支持附带待办「附件」区的图片）；
   - **防尴尬拦截**：飞书评论 API 不返回直接粘贴在评论框里的图片（仅返回字面 `[Image]`）。当评论包含 `[Image]`/`[图片]` 且待办「附件」区没有未发送图片时，机器人会自动拦截发送并在待办内私下提醒，避免向工作群发出 `[Image]` 字面文本。

```bash
export PATH="/Users/pengzhan/.nvm/versions/node/v26.14.0/bin:$PATH"
cd /Users/pengzhan/xingchenghaoyu/feishu

# 查看机器人已加入的群、监听基线与历史回复记录
npm run taskwatch:status

# 只读干跑检查
npm run taskwatch:dry-run

# 常驻运行（或用 scripts/com.feishu.task-watch.plist.example 配置 macOS launchd）
npm run taskwatch:run
```

---

## 构建与测试

```bash
npm run typecheck
npm run build
npm test
```
