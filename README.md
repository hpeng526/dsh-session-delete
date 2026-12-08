# dsh-session-delete

DeepSeek Harness（DSH）Web 插件：在侧边栏提供**永久删除会话**的能力——既可删除单个会话，也可一键清理所有已归档会话。

## 功能

### 1. 删除单个会话

- 会话「…」菜单中新增红色的「删除会话」项；
- 弹出确认框（显示会话标题，明确提示不可撤销）；
- 确认后由 Host 端执行完整删除流程：
  1. 校验会话 ID 语法；
  2. 通过 sessionPersistence.stat 确认存储中存在该会话；若存储记录已不存在（会话目录/日志早已被删，只剩注册表或缓存残留的“幽灵”条目），则走幂等清理：清除工作区成员关系、归档/置顶标记与派生产物并广播移除事件，按成功处理；
  3. 若该会话的 Agent 正在运行，先取消并等待其停止（最多 8 秒，仍运行则拒绝删除）；
  4. 通过 workspace/session-activity 检查无活动任务；
  5. 从所有工作区实体中解除关联，清除归档/置顶标记；
  6. 删除会话目录（先扫描定位，带根目录包含性校验）；
  7. 删除派生产物：投影缓存记录与 SQLite 搜索索引（含 WAL sidecar），仅在目录被证明是 DSH storages 树时才触碰；
  8. 广播 api-session/removed，所有客户端立即移除该行；
- 若删除的是当前打开的会话，会在同一工作区打开一个全新会话。

### 2. 批量清理已归档会话（v0.2.0 新增）

- 只要存在已归档会话，侧边栏底部就会出现「清理已归档会话」入口（宽栏显示整行按钮 + 实时数量；窄栏显示圆形图标按钮）；
- 点击后弹出确认框，明确提示将删除**全部**已归档会话及数量；
- 确认后 Host 端逐个执行与单个删除完全相同的受保护流程（信任校验、停止 Agent、活动检查、解除关联、删目录、清派生产物、广播事件）；
- 清理是"尽力而为"的：单个会话失败（如意外仍在运行、工作区拒绝）只会被记入失败列表，不会中断整批清理；
- v0.2.1 起，归档列表中存储记录已消失的"幽灵"条目不再报 `session/not-found` 失败，而是自动清除残留的工作区记账与投影缓存并计入已删除——此前这类条目会永远卡在归档列表里，导致每次清理都失败；
- 结果以一条 Toast 反馈：全部成功 → 成功提示；有失败 → 警告提示（含成功/失败数量）；没有可清理的 → 普通提示。

**注意：删除不可恢复。**

## 接口

- GET /api/session-delete/health — 就绪探针；
- POST /api/session-delete/delete — JSON `{ "sessionId": "..." }`；返回 `{ ok: true }` 或 `{ ok: false, error: { code, message } }`；
- POST /api/session-delete/delete-archived — 空 JSON body 即可；返回 `{ ok: true, deleted: [...], failed: [{ sessionId, code, message }] }`，仅当工作区注册表不可读时返回 `{ ok: false, error: {...} }`（code 为 service/unavailable）。

所有请求先经过 connection.requestRejection 信任校验。

错误码：session/invalid、session/not-found、session/active、workspace/refused、service/unavailable、delete/failed。

## 安装

### 从 GitHub 安装（推荐）

在 Web GUI 侧边栏「插件」页直接输入：

    github:hpeng526/dsh-session-delete

或命令行（`<profile>` 换成你的 profile 名，如 `web` / `desktop`）：

```bash
dsh plugin --profile <profile> add github:hpeng526/dsh-session-delete
```

也接受完整 git 地址：`git@github.com:hpeng526/dsh-session-delete.git`（SSH，私有仓库需本机有对应 key）或 `https://github.com/hpeng526/dsh-session-delete`；在任意 spec 后加 `#分支/标签/commit` 可固定版本。git 方式安装的是克隆副本，上游更新后需重新安装。

### 从本地目录安装（开发调试）

在 Web GUI 中：**Plugins → Add plugin**，选择本目录（dsh-session-delete/）；或命令行：

```bash
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-session-delete
```

本地目录以软链接方式安装，改完代码重启 DSH 即生效，适合开发。

安装后重启 DSH 生效。

## 开发

- Host 端：index.js → src/host/{plugin,http,delete-session,delete-archived,paths,errors}.js；
- Client 端：client.js（通过 window.__ModuleLoader__ 加载，注入 slots/locale/sessions/workspaces）；
- 路径编码（src/host/paths.js）与 @deepseek-ai/dsh-session-persistence-jsonl 的磁盘布局保持一致，后端布局变化时需同步修改；
- 侧边栏底部操作区（sidebar.footer.action）是单行 flex 容器，本插件通过注入的 `[class*="footerActions"]:has(> .sds-cell)` 规则让容器在自身存在时允许换行，避免与内置 CordisPanel 行冲突；
