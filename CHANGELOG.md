## [Unreleased]

### 面板与编辑器

- **DSH 改动 diff 新增「打开当前文件」**：全文快照 diff 的两侧都是虚拟文档，VS Code 内置的「打开文件」无法定位真实路径。现在 DSH 打开的 diff 编辑器标题栏会多一个按钮（命令面板中为 `DSH: 打开当前文件`），点击后在普通编辑器打开该改动对应的磁盘真实文件（跟随当前磁盘内容，不是快照）。普通 `dsh-diff` 之外的 diff 不显示该按钮。
- **对话里的图片可在 VS Code 中打开**：以前点对话中的图片只在 DSH iframe 内弹原图 lightbox，面板较小时看不清。现在桥接拦截两类图片按钮的点击——附件/历史消息的缩略图（`MessageImage`），以及 Markdown 正文中的图片（含助手回复里的截图，`LoadedMarkdownImage` 的 `imageButton`）——在 iframe 内把图片（`blob:`/`data:`/URL）读成 data URL 发给扩展；扩展按内容哈希写入 `globalStorage/images/` 并用 VS Code 的图片预览打开（`vscode.open`，可缩放、可拉大窗口）。普通浏览器/未握手时保持 DSH 原生 lightbox。
- **Reload Window 后自动回到上次的对话**：此前重载后新面板又会请求工作区绑定（`uiWorkspace.openWorkspace` 打开/复用空白会话），把当前对话顶掉；同时 DSH 自己的会话恢复依赖 `localStorage`（`dsh.sessions.current`），而 iframe 用的本地代理 origin（随机端口）每次重载都会变，记住的会话也随之丢失。现在桥接把当前显示的会话 id（`uiWorkspace.selection`）变化上报给扩展，扩展按 VS Code 工作区根把最近活跃会话存进 `globalState`；Reload 后随后续页面加载把该 id 随 `hello` 下发，桥接跳过工作区空白会话绑定，等 DSH 列表与自身启动恢复就绪后调用 `uiWorkspace.openSession(id)` 切回上次会话。新开的编辑区标签页、首次使用（无保存会话）以及旧版 DSH 没有该接口时保持原有行为；找不到的会话会被跳过并回退上报当前会话。
- **恢复会话时不再重抓旧快照（消除自动恢复后的忙光标）**：summary 成功响应后先等扩展的 `snapshotStateAck` 回执，已确认存在的快照文件直接跳过 `/api/changes.diff`；`saveTurn` 对内容完全相同的重复保存变为幂等 no-op（不重写 `index.json`、不遍历 blob），避免 Reload 后自动打开长对话时把几十轮旧快照重新抓取/写盘导致 5–6 秒的忙光标。
- **点击对话里的文件夹路径不再报错**：之前文件夹链接也被当成文件/差异目标，只弹「Cannot open a directory as a file or diff」警告。现在 `bridgeOpenFile` 遇到目录时：工作区内用 `revealInExplorer` 在 VS Code 资源管理器里定位，工作区外用系统文件管理器打开（`openExternal`）；改动卡片里指向嵌套 git 仓库的目录条目仍保留原有的提交提示。
- **带行号的文件链接（`modulejob.cpp:407`）在 VS Code 里定位到指定行**：DSH 的 MarkdownFileLink 把路径放在 title、行号只体现在链接文字里。现在桥接的 `resolveFileEntryTarget` 从按钮文字/title 解析 `:行`、`:行:列`、`:行-行`、`#L行` 后缀，随 `openFile` 的 `line` 字段转发给扩展；扩展用 `showTextDocument` 把光标定位到该行（零基 `line-1`）。按文件名兜底查找时也保留行号；修改类工具行的 diff 行为不变。

### 可靠性与隐私

- 不同远程环境使用相同的 DSH 地址和端口时，各自保存登录状态。升级后首次连接远程环境时可能需要重新登录。

## [0.5.5] - 2026-12-21

### 面板与编辑器

- 修复远程转发端口变化后面板 HTTP 与 WebSocket 请求被拒的问题。感谢 @ligengxs（#66）。
- 从历史会话点击工具行时按该会话的工作目录打开文件和差异。感谢 @G-Yong（#67）。
- DSH 获得键盘焦点时显示主题色边框。目录和 Git 仓库显示操作提示，已保存的历史快照仍优先打开。感谢 @G-Yong（#68）。

### 可靠性与隐私

- 会话 Cookie 在访问对应实例时迁移到 VS Code SecretStorage。成功保存后清除该实例的旧记录。
- 收紧桥接安装、临时图片及历史快照的文件处理，按 UTF-8 字节限制摘要缓存。
- 面板关闭时释放上游事件流，Git 查询增加超时和工作区信任检查。
- 子进程日志按完整行处理登录网址，桥接只处理父窗口发来的消息。

### 开发与文档

- 更新中英文首页、用户指南和贡献流程。CI 检查分支、版本、文档与安装包，并从测试运行结果生成统计。

## [0.5.4] - 2026-12-15

### 新增

- **每轮改动的全文快照（跨重启保留历史 diff）**：此前点击历史卡片能看 diff 需要两个条件——DSH Host 还活着（hunk 来自内存/tmpdir）且磁盘仍是该轮结束时的内容；还原/删除文件或 DSH 重启后只能退回 git 基线，甚至打不开。现在桥接在 summary 首次成功拿到时（回合刚结束）立刻抓齐本轮每个文本文件的 hunk，扩展用「当前磁盘内容 + 反向套用 hunk」还原改前/改后全文，按内容哈希持久化到扩展 `globalStorage` 的 `changes-snapshots/`（`index.json` + `blobs/<sha1>`，去重；30 天 / 200 轮 / 单文件 2MB / 总 64MB 上限）；点击时按点击所在的会话轮次（`data-chat-turn`）定位 `sessionId/seq/index/turn` 坐标，优先读这份全文快照开 diff——之后即使文件被还原、提交、再次修改，或 DSH 重启，每轮历史 diff 都照常显示（与 VS Code Chat 的 checkpoint 快照同理）。扩展保存快照后会回执已存下标（历史回放时桥接再按轮次查询），快路径点击直接带坐标、不再请求 Host 的 `/api/changes.diff`（Host 按需计算 diff，往返通常要几百毫秒）；快照缺失才回退到原来的 hunk/git 链路。
- **外部启动 DSH 的自动发现**：桥接插件的 Host 侧监听 `webserver/entry-url`，把当前
  DSH 的登录启动网址写入 `$DSH_HOME/.vscode-launch-url-<port>.json`（权限 `0600`）。
  扩展复用外部启动的 DSH 时自动读取该文件并完成登录，无需手动粘贴。安装器会按字节
  比较 Host 侧 `index.js`，已有桥接安装会在下次激活时刷新。
- **DSH ≥0.2.3 / 0.3.0 设备配对（按能力探测门控）与灵活登录输入**：
  - `probeServiceDetail()` 识别匿名 401/403 页面里的 `<dsh-device-pairing>` 标记，仅在宿主实际支持配对时才在登录页渲染「申请配对」入口（0.2.2 及更早版本保持不显示，避免 404）；
  - 实现完整设备配对流（`POST /pairing/request`、`/pairing/status`、`/pairing/cancel`）并持久化签名会话 cookie；
  - 登录框支持直接粘贴 43 位裸 token、`localhost` 别名以及 `--public-url` 链接并自动归一化到当前目标 `host:port`（不同回环端口仍保留原 host 触发不匹配提示）。
- **扩展显示语言覆盖（`dsh.language`）与完整英文日志/右键菜单本地化**：新增 `dsh.language`（`auto` / `en` / `zh-cn`）设置，支持不改 VS Code 界面语言独立切换扩展日志、状态栏 tooltip 与面板提示语言，修改设置后即时刷新；同步把 Output 通道日志与桥接右键菜单（`Copy` / `Paste` / `Cut` / `Select All` / `Undo` / `Redo`）纳入中英双语本地化，简体中文体验保持不变。
- **连接外部实例（#61）**：新增 `DSH: 连接外部实例` 命令与 `dsh.connectExternal` 消息入口；关闭 `dsh.autoStart` 后失败/停止占位页也会显示该按钮。用户可输入 `host:port` 或启动网址，插件探测并切换到运行中的外部 DSH，不拉起子进程；从自启服务切换时会先停止旧子进程，停止外部连接也不会误停外部进程。
- **自动清理登录记录（#64）**：新增 `DSH: 清理登录记录` 命令，激活时也会检查 DSH Desktop 的 `Network/Cookies` 数据库；当环回 `dsh-auth-*` Cookie 超过阈值时先备份数据库，再保留最新一条、删除其余匹配 Cookie，并清理本插件自身的历史备份与过期 launch-url 文件。需要运行时内置 `node:sqlite`，不支持时记录跳过日志；不会删除其他 Cookie 或 DSH 凭据。

### 修复

- **侧边栏对话时右键添加文件/选区会误开页面（回归）**：右键「添加到对话」此前只查找
  编辑区面板，找不到就新建页面版 DSH，导致侧边栏使用中也会多开一页。现在会先在所有
  可见的 DSH 面板（左右侧边栏与编辑区）中选择最近使用的一页；隐藏标签页不再抢占目标，
  只有全部面板都不可见时才沿用新建页面的旧行为。
- **识别 DSH 0.3 的 HTML 登录页**：未登录探测不再只认旧版 `dsh web` 纯文本响应；
  当前版本渲染的 `Connect to this Host` 页面（`enterAuthenticationPage` /
  `dsh-device-pairing`）也能被识别为运行中的 DSH，避免被误判为端口占用而级联换端口。
- **`--public-url` 启动的登录网址可以自动捕获**：dsh 打印公网/反代地址
  （如 `https://example.com/?token=…`）时，按进程级 token 改写到扩展实际通信的回环
  目标后再兑换 cookie；手动粘贴公网启动网址同样支持。环回地址但端口不匹配的残留输出
  仍会被拒绝。
- **DSH Desktop 0.3 环境头显示「未知」版本（#56）**：Desktop 0.3 将 CLI 运行时打进
  `resources/app.asar`，磁盘上不再有可读的 `package.json`。新增 asar 清单读取，
  按 `dsh/node_modules/@deepseek-ai/dsh/package.json` 读取真实版本。
- **启动超时后残留子进程与双面板重复启动（#57 / #63）**：超时先停止本次拉起的子进程
  再允许重试；`ensureRunning` 并发调用共享同一个启动过程，两个面板不会各拉一个实例；
  失败页与停止页区分自启/外部实例，避免误判端口占用。配置切换 host/port 后外部目标
  也会重新探测，不再因 ready 快照短路沿用旧地址。
- **外部实例与自动启动文档对齐（#61 / #62）**：README 中英补充关闭 `dsh.autoStart`
  后连接外部实例的方式，并同步登录页排查说明。

### 测试

测试用例共 479 个；本地 Linux 验证 476 个通过、3 个按环境门控跳过。

## [0.5.2] - 2026-12-13

### 新增

- **编辑器右键「将所选内容添加到 DSH 中」**：在编辑器里选中代码后，从右键菜单把选区所在文件以
  `@路径: 起~止` 插入 DSH 输入框（行号 1 基，单行只写一个数字；跨行选区的结束位置在行首时不包含该行）。
  行号只是正文提示，`@` 部分仍是普通文件引用；**冒号后必须留空格**——DSH 的 @ 引用以空白为界，写成
  `@a.ts:10` 会把 `:10` 一并当成路径、引用直接失效。命令标题随 VS Code 语言本地化
  （英文 `Add Selection to DSH`），右键菜单只在有选中内容时出现。
- **「本轮改动」卡片用 VS Code 原生 diff 打开（优先 DSH turn 快照）**：会话里的 `Edited N files`
  卡片（DSH 的 `ChangedFiles`）原先点击文件行/单文件卡头会打开 DSH 内置的右侧 review 面板。现在
  改为用 VS Code 的 diff 编辑器打开，并优先使用 DSH 的 turn 快照：桥接在页面里按 summary 清单定位
  文件 index 后取 `/api/changes.diff`，扩展侧用「磁盘当前内容 + 反向套用 hunk」还原改前侧，忠实
  反映卡片里的 +N/-M——即使改动已经提交也能看到本轮改了什么。快照取不到 / 对不上 / 二进制时退回
  git `HEAD` 基线；相对 `HEAD` 也没有改动时打开文件并提示，不展示空 diff。文件路径取自按钮
  `aria-describedby` 指向的隐藏 span（DSH 0.2.2-rc.5 产物实证）。多文件卡头没有 `aria-describedby`
  （打开的是整轮 review），保持 DSH 行为。
- **修改类工具行的文件链接打开 diff**：chat 处理过程 / trajectory 里 `write` / `edit` /
  `apply_patch` 工具行的文件链接（`ToolRow` 的 `fileLink` / `fileTargetLink` 按钮）改为打开同一套
  VS Code diff（同样优先 turn 快照）；`read` / `search` 等只读工具保持直接打开文件。
- **「本轮改动」卡片在会话历史里保留**：DSH 的改动清单由 Host 按「内存记录 + tmpdir 快照」按需
  服务，进程重启 / 会话释放后同一坐标一律 404，历史里的卡片随之消失。现在把页面成功拿到的
  summary 清单存进扩展宿主 `globalState`，重启后 404 时回放缓存；30 天过期、最多 200 条 / 512KB，
  只缓存清单（文件与行数），不缓存 diff。

### 修复

- **Windows 短路径下 diff 基线误判（CI 发现）**：`git rev-parse` 可能返回 8.3 短名
  （`RUNNER~1`），与完整路径直接比较会得出「仓库外」，diff 退化为普通打开；现在两边
  先 `realpath` 再比较。
- **本地代办代理补上浏览器侧来源校验（安全审计）**：代理会向本机随机端口注入 30 天会话
  cookie，此前任何网页只要能请求到该端口（端口扫描 + DNS rebinding，或跨站请求）就能驱动
  DSH 会话。现在入站请求的 Host 必须是代理自身的回环 authority（`127.0.0.1:<port>` /
  `localhost:<port>`），携带 Origin 时必须同源，否则 403；WebSocket 升级走同一校验。
  非浏览器本机进程通常不带 Origin，行为不变（威胁模型仍与 README 一致）。
- **点击会话里的邮箱地址（`mailto:`）后整个面板空白（0.5.1 反馈）**：DSH 前端只给 http(s)
  链接挂 `target="_blank"` 与 onClick 处理器，`mailto:` 等其它协议就是普通 `<a href>`，点击会让
  webview 里的 iframe 自己导航到外部协议；VS Code 无法处理外部协议，导航失败后 iframe 停在空白页
  （只能重启服务恢复）。现在桥接的点击拦截把 `mailto:` 列入白名单并转发
  `vscode.env.openExternal`（交给系统邮件客户端）；其它未列入白名单的显式协议
  （`tel:` / `file:` / `javascript:` 等）一律 `preventDefault`，不再让 iframe 自己导航。
  扩展侧的协议双重校验同步放行 `mailto:`。

### 测试

测试用例共 413 个；本地验证 410 个通过、3 个按环境门控跳过（Windows 专属用例 1 个 +
需要可写 DSH_HOME 的真实 dsh 集成用例 2 个）。CI 兼容矩阵在 Ubuntu 与 Windows 上跑全量测试
（Windows 侧 411 通过 / 2 跳过）。

## [0.5.1] - 2026-11-28

### 新增

- **新开的 DSH 标签页自动绑定 VS Code 工作区**：以前 DSH 的 Web UI 会话总是落在它自己
  workspace 列表里选中的目录（首次使用是 `<Documents>/deepseek-harness/default-workspace`），
  与 VS Code 当前打开的文件夹无关。现在新开的编辑区标签页会在握手时把 VS Code 工作区根
  （`dsh.workspaceRootIndex` 选出的那个根）交给页面桥接，桥接调用 DSH 客户端接口
  `workspaces.create({ path })`（幂等）与 `uiWorkspace.openWorkspace(id)`，把 DSH 切到该工作区
  并打开（复用）一个空白会话。侧边栏入口（活动栏/辅助侧边栏）在每次重新打开时也会绑定一次；
  重载窗口恢复的编辑区标签页不触发，保留原会话。
- **设置 `dsh.workspace.autoOpen`**（默认 `true`）：关闭后保持 DSH 自己上次的工作区；
  没有打开工作区文件夹时自动跳过。多个 VS Code 窗口共用同一个 DSH 端口时，后打开的新标签页
  会把共享服务的默认工作区切到自己窗口的文件夹（既有共享服务设计，记为已知边界）。

### 实现说明

- 扩展在 `bridgeHello` 中新增 `workspaceRoot` / `bootstrapWorkspace` 两个字段；桥接收到后等
  `workspaces` / `sessions` 客户端列表就绪再切换（保证空白会话复用，不会每开一页新建会话），
  并在收到桥接的「绑定完成」回执后停止下发（页面重渲染/重载不会反复切换）。老版本 DSH 缺少
  `workspaces` / `uiWorkspace` 服务时静默降级，不影响文件/剪贴板等既有桥接能力。

### 修复

- **内联握手脚本被注释里的结束标签提前截断（0.5.1-test2 真机反馈）**：工作区绑定的注释在生成的
  内联脚本里写入了 `</script>` 字面量，HTML 解析器提前结束脚本，剩余代码被当文本在页面上闪一下，
  桥接握手完全不启动（文件/剪贴板等桥接能力也一起失效）。现在注释不再包含该字面量，并新增
  「脚本开闭标签数量一致」回归测试；桥接的绑定失败原因也会随回执写进扩展日志。
- **编辑区标签页图标不显示（图一）**：`createWebviewPanel` 创建/序列化器恢复的标签页都没有设置
  `iconPath`，VS Code 只显示通用占位图标。现在统一设置 `{light, dark}` 两套鲸鱼单色图标
  （与编辑器标题栏图标同源），标签页上能直接认出 DSH。
- **编辑区标签页无法多开（图二）**：v0.5.0 再次点击图标只 `reveal()` 已有标签页。现在每次点击
  都新建独立标签页（每个标签页一个 provider，关闭时解绑并释放 manager 订阅），与 Claude Code
  一致；首个标签页仍开在新的一列，后续标签页与已有 DSH 标签页同列，不再无限分列。
- **右键文件夹仍显示「将文件添加到 DSH 对话」（图三）**：VS Code 的菜单标题来自命令本身，
  现在拆成 `dsh.addToChat` / `dsh.addFolderToChat` 两个命令，用 `explorerResourceIsFolder`
  分流：文件夹显示「将文件夹添加到 DSH 对话」，文件显示「将文件添加到 DSH 对话」。
- **添加进对话的文件夹引用无法应用（图四）**：原来只发 `@路径`，DSH 按文件引用解析文件夹
  `test`，打不开也应用不上。DSH 的 @ 语法（`dsh-file-reference/grammar` +
  `ui-reference/user-text-rules`）要求文件夹以 `/` 结尾、含空白用成对引号；现在由扩展侧按语法
  生成：文件夹插入 `@test/`，含空白为 `@"my dir/"`，路径相对工作区根（与 DSH 会话 cwd 一致），
  工作区外退回绝对路径。桥接只负责原样写入，不再自己拼 `@`。
- **启动时右下角不显示 DSH（图五）**：状态栏项不是激活事件，插件在新窗口里没被激活时不会创建。
  `activationEvents` 增加 `onStartupFinished`，窗口启动即显示状态栏 DSH（服务仍是打开面板时才启动）。
- **点击状态栏 DSH 打开的不是编辑区（图五）**：命令从聚焦侧边栏的 `dsh.openPanel` 改为
  `dsh.openFromTitle`，在编辑区新开一个标签页，与编辑器标题栏图标同一入口、同样支持多开。

### 测试

测试用例共 359 个；本地验证 356 个通过、3 个按环境门控跳过（Windows 专属用例 1 个 +
需要可写 DSH_HOME 的真实 dsh 集成用例 2 个）。

## [0.5.0] - 2026-11-21

### 新增

- **编辑区标签页入口（默认行为变更）**：编辑器标题栏的 DSH 图标不再跳转右侧辅助侧边栏，改为在编辑区
  打开一个 DSH 标签页（`WebviewPanel`，切走标签页时保留 iframe 会话），形态与 Claude Code 一致：
  首次打开落在**新的一列**，不再覆盖当前编辑器所在那列；重载窗口后标签页由序列化器自动恢复；
  再次点击图标只聚焦、不重复开；关闭后再次点击可重新打开（修复关闭与状态回调竞态导致的
  “Webview is disposed”）。侧边栏入口保留，「DSH: 在辅助侧边栏打开」命令照旧可用。

- **资源管理器右键「将文件添加到 DSH 对话」**：在资源管理器里选中文件（支持多选）后右键，
  一级菜单项「将文件添加到 DSH 对话」（与 VS Code 内置的「将文件添加到聊天」同分组），
  扩展会把 `@相对路径` 插入 DSH 输入框；面板没打开会先打开。
  路径优先取相对工作区根（工作区外的文件用绝对路径），换行统一为正斜杠。桥接未握手或页面里
  找不到输入框时给出可见提示，不会静默失败。

### 变更

- **状态栏改为静默显示**：状态栏项从「✓ DSH: 运行中」（绿色）改为只显示 `DSH`——运行中不着色、
  不加产品图标（`StatusBarItem.text` 只支持文本与 codicon，不支持图片，codicon 也没有鲸鱼）；
  启动/停止显示转圈图标、失败显示红色叹号，具体状态与错误放进 tooltip，避免常驻的彩色条目抢注意力。

- **图标改为紧贴内容画布（issue #46）**：编辑器标题栏与活动栏/辅助侧边栏的 DSH 图标去掉白色圆角底，
  `viewBox` 紧贴内容（原 128 画布中内容只占约 73%，看起来明显偏小）；鲸鱼是宽扁造型，等比缩放在
  方形图标位里永远显矮，因此纵向拉伸 **10%**（`preserveAspectRatio="none"` + `viewBox` 高度 ÷1.1），
  在 24px 位里得到约 24×20，与 codicon 的实际尺寸一致，同时肉眼几乎看不出变形
  （拉满 1.34 倍的版本会被看成「变胖」，已按真机反馈回调）。
  颜色上：标题栏用 `{ light, dark }` 两份单色资源（`#424242` / `#C5C5C5`）；活动栏容器图标只能单文件
  （VS Code 的 `viewsContainers.icon` 只接受路径字符串，传 `{light,dark}` 会渲染成空白占位），
  故用中性灰 `#8A8A8A`，在明暗主题下都可辨认。

### 修复

- **面板内语音输入不可用（VS Code 平台限制）**：VS Code 创建 webview 的 iframe 时只声明了
  `cross-origin-isolated` / `autoplay` / `clipboard-*` 权限，没有 `microphone`；webview 文档因此
  拿不到麦克风授权，内层 iframe 再写 `allow="microphone"` 也无法向上追溯，表现就是 DSH 语音设置页
  恒提示「麦克风权限未开启」且系统不弹授权框（已对照 1.147 运行时源码核实）。
  现在面板右下角会自动检测（Permissions Policy）并给出「在浏览器中打开」的提示；
  点过右上角的关闭后写入全局状态，之后所有窗口都不再显示（真机反馈：不要每次都弹）。
  真正的语音输入请用浏览器打开 DSH。

- **点击图片链接始终打不开（issue #43）**：DSH 为保留缩略图预览，不给 markdown 图片链接的按钮写
  `title`，桥接只能退回按钮文案（通常就是文件名），扩展按会话 cwd 拼出的路径往往不存在，报
  `Unable to resolve nonexistent file`。现在先判断拼接后的路径是否真实存在：存在就照旧打开；
  确实不存在时改为在工作区里按文件名查找，唯一命中才打开，同名多个或零命中都给明确提示，
  不再把点击交给编辑器去开一个不存在的路径。存在性判断用异步 `workspace.fs.stat`，
  避免同步调用在网络盘上卡住扩展宿主；按名查找返回原始 `Uri`，虚拟工作区不丢 scheme。
- **DSH Desktop 装在自定义目录时提示「未找到可用的 dsh」（issue #44）**：判断「是不是 Desktop 安装」
  原先要求路径里必须出现 `DeepSeek Harness` 目录名，用户把 Desktop 装在 `D:\dsh` 这类自定义目录时，
  命令会被当成 npm 全局 shim，推导出的 `bin.js` 不存在后候选被丢弃，Desktop 的 PATH 兜底又被同一判据
  过滤掉，最终 `resolveLaunch()` 返回 `null`。现在改按**目录结构**识别
  （`<根>\resources\runtime\cli\bin\dsh.cmd`，根目录名不限），并顺带让这类安装的版本探测能读到 dsh 版本。

### 测试

测试用例共 341 个；本地验证 340 个通过、1 个 Windows 专属用例在非 Windows 平台跳过。
当前测试数量由 README 与本节共同校验，已发布版本的历史测试数字保持不变。

## [0.4.4] - 2026-11-08

### 修复

- **停止服务时文案仍显示「正在启动」**：面板占位页和状态栏原来把所有非就绪状态都归为启动中，
  点击「停止服务」后仍显示 Starting / 启动中。现在 detecting / waiting / stopping 分别显示
  「正在检查 DSH 服务…」「正在等待 DSH 服务就绪…」「正在停止 DSH 服务…」，
  状态栏在 stopping 时显示「DSH: 正在停止」（橙色，与启动中的黄色区分）。
- **DSH Desktop 装在非默认盘符时启动 ENOENT（issue #41）**：PATH 命中的 Desktop `dsh.cmd`
  过去被从 npm 候选中丢弃后没有兜底，默认 `%LOCALAPPDATA%` 探测又落空。现在按候选类型分别扫描
  PATH，并把 PATH 命中的 Desktop 命令作为「配置路径 → 默认目录 → PATH」的最后一档候选；
  同时修正 Desktop 命令排在 npm 前面时 npm 版永远找不到的问题。

### 测试

测试用例共 324 个；本地验证 323 个通过、1 个 Windows 专属用例在非 Windows 平台跳过；
CI（无 dsh）下另有 2 个真实 DSH 集成测试按环境门控跳过。
当前测试数量由 README 与本节共同校验，已发布版本的历史测试数字保持不变。

## [0.4.3] - 2026-10-16

### 新增

- **启动来源可选** `dsh.launchPreference`（`auto` / `npm` / `desktop`，默认 `auto`）与 `dsh.desktopCommandPath`：
  首选的那种 `dsh` 安装不存在时自动改用另一种，并在日志与「复制日志」的环境信息头里写明实际来源与实际入口。
- **DSH Desktop 启动支持**（issue #30、#31）：Windows 上 npm 全局安装与 Desktop 安装都能启动。
  npm 装法仍以 `node <bin.js>` 直跑；Desktop 的 `dsh.cmd`（同目录没有 `node_modules` 布局）改为
  `cmd.exe /d /s /c` 直接执行脚本本身，不再推导出不存在的 bin.js；`dsh.executablePath` 指向
  `.cmd`/包装脚本时同样直接执行该脚本。

### 修复

- **相对路径点击提示不可诊断（真机反馈，`0.4.3-test4` 实测）**：点纯文件名（如 `a.png`）只提示
  「无法解析路径：a.png」，看不出缺的是会话 cwd 还是工作区根。现在桥接会带上诊断原因
  （`no-ctx` / `no-sessions-api` / `no-session-id` / `session-not-in-list` / `session-has-no-cwd`），
  提示写明缺哪个基准并给绝对路径的出路。
- **日志噪音与版本号（真机反馈，`0.4.3-test3` 实测）**：PATH 里只有 DSH Desktop 的命令时，
  npm 分支不再去推导 npm 布局的 bin.js（原先每次启动都刷「bin.js missing」并多算一个候选）；
  环境信息头新增从 Desktop 运行时包清单读出的 `dsh 版本`（原先恒为「未知」）。
- **DSH Desktop 启动失败（真机反馈，`0.4.3-test2` 实测）**：含空格路径下 cmd 收到的是被 Node
  二次转义的字面引号，报「文件名、目录名或卷标语法不正确」。改为：桌面端目录若存在 `bin.js`，
  直接 `node bin.js`（与 npm 装法同构，完全不需要 cmd 引号）；否则才用 cmd，并以
  `windowsVerbatimArguments` 原样传命令行。
- **DSH Desktop 启动失败（真机反馈，`0.4.3-test1` 实测）**：`cmd.exe /d /s /c` 执行含空格的脚本路径时
  必须写成 `""…dsh.cmd""`（`/s` 会剥掉最外层引号），否则 cmd 在空格处截断并报
  「'C:\Users\…\Programs\DeepSeek' 不是内部或外部命令」，服务反复换端口重试后失败。
- **面板里点图片/PDF 打不开**（issue #33）：交付物改用 `vscode.open` 打开，由 VS Code 自选编辑器
  （图片预览 / 内建 PDF / 二进制占位页），不再用只能开文本编辑器的 `showTextDocument`。
- **相对路径按错误基准解析**（issue #32）：桥接转发文件时携带**会话 cwd**（取法同 DSH 官方前端）；
  取不到 cwd 时不阻塞点击，退回工作区根并在日志说明。
- **切换 host/port 后桥接误报健康**（PR #35 隐患）：端点变化一律作废旧握手；仅换 profile 时，
  只有「就绪的外部服务」继续复用握手，自启服务按新 profile 重启后等新页面握手。
- **卸载钩子的写入面**（PR #35 隐患）：遍历 `profiles/` 时要求条目同时满足「名字合法、非符号链接、
  realpath 仍在 profiles 内」，避免符号链接把 `$DSH_HOME` 之外的 `cordis.patch.yml` 改写掉。

### 桥接与 profile（合并 PR #35，贡献者 @jubeater）

- **可配置 DSH profile**：新增 `dsh.profile`，默认 `web`，启动参数和桥接安装目录使用所选 profile。
- **多 profile 桥接清理**：其它 profile 仍注册桥接时保留共享副本，最后一个使用者卸载后再清理。
- **profile 切换握手**：仅保留就绪外部服务的握手结果，自启服务或服务未运行时等待新握手。

### 测试

测试用例共 318 个；本次验证 315 个通过，2 个真实 DSH 集成测试按环境门控跳过、1 个 Windows 专属用例
在非 Windows 平台跳过。当前测试数量由 README 与本节共同校验，已发布版本的历史测试数字保持不变。

## [0.4.2] - 2026-09-28

> 版本号说明：原计划的 `0.4.1.1` 是四段式版本号，VS Code 扩展清单不接受
> （实测 `vsce package` 报 `Invalid extension "version"`，只允许 `major.minor.patch`），
> 因此本次改动以 **0.4.2** 为单位发布；开发期试产包为 `0.4.2-testN`，桥接包与插件始终同版本号。

### 撤回

以下能力由 PR #11 引入、随 0.4.1 发布，经实测**不完善**，本版整体撤回，待原作者基于最新
`main` 重新提交后再评估：

- **编辑器上下文联动**：面板工具条（当前文件 / 加入 / 自动跟随）与 `dsh.context.*` 两个设置项。
  撤回原因是交互设计不成立——注入内容固定为「当前文件路径」，且**直接作为消息发进会话**，
  用户既无法选择要发送什么，也没有发送前确认/编辑的机会；
- **右键菜单命令**：`dsh.addFileContext`、`dsh.askAboutFile`、`dsh.addPathContext`
  及其在编辑器/资源管理器/标签栏的菜单项（`dsh.sendSelection`、`dsh.openContextPanel` 回到 0.4.0 行为）；
- **工作区自适应**：切换工作区时自动以新项目为 cwd 重启服务并注册工作区。

因此 **issue #27（切一次活动编辑器就整页重载面板）随撤回消失**：该重载由「活动编辑器变化 →
上下文工具条刷新 → 重渲染 webview（每次重建 nonce 即整页重载）」这条链路触发，链路本身已整体移除。
（报告者 [@AAAwoshi](https://github.com/AAAwoshi) 给出了完整定位、日志采样证据与最小补丁，
并做了补丁前后的对照复测；[@HafenYin](https://github.com/HafenYin) 一并确认了该现象的复现频率。）
面板缩放的即时生效不受影响——配置变更仍走 `refreshContextBar()` 重渲染，只是不再由文件切换触发。

### 升级提示

- 若你曾在设置里配过 `dsh.context.autoFollow` 或 `dsh.context.followDebounceMs`，升级后这两项
  会显示为**未知配置**（功能无影响），在 `settings.json` 或设置界面里删掉即可；
- 本次未改动桥接协议与图片转发链路，发图、外链跳转、面板点击文件转发均不受影响。

### 测试

测试用例由 326 降至 284（移除随 PR #11 引入的 52 个用例，新增 #27 回归防线、本地化一致性守卫、文档数字一致性守卫），
`npm run typecheck` 无错误，`npm test` 284/284 全绿。

## [0.4.1] - 2026-09-21

> 版本号说明：原先并入 main 的 `0.5.0` 编号已**回退并入本版 0.4.1**（该版本从未发布到商店，
> 回退不产生用户可见的版本断档）。0.4.0 之后的所有改动都以 0.4.1 为单位发布。

### 新增

- **面板网页缩放** `dsh.panel.zoomLevel`（issue #8）：可把内嵌的 DSH 页面整体放大/缩小
  （下拉档位 50%–150%，每 5% 一档共 21 档；更细的值可在 `settings.json` 直接写 0.5–1.5 的任意数值。默认 100%）。
  实现为「iframe 逻辑尺寸 = `calc(100% / zoom)`、再 `transform: scale(zoom)` 且原点在左上」，
  物理尺寸恒等于面板可用区域，因此缩小与放大两个方向都完美铺满、无滚动条，点击命中也准确
  （真机几何实测：0.5/0.75/1/1.25/1.5 × 有/无工具条，留白 0、容器内三处取点命中均为 iframe）。
- **子进程环境变量注入** `dsh.env` 与 `dsh.useEnvProxy`（issue #18）：向 DSH 子进程注入额外
  环境变量（与父进程环境合并，原有变量全部保留）。`dsh.useEnvProxy` 开启时会确保
  `NODE_OPTIONS` 含 `--use-env-proxy`（不覆盖用户已有的其它 NODE_OPTIONS 选项），
  解决**必须走代理的网络里 DSH 无法请求模型 API** 的问题——Node 的原生 fetch 默认不读
  `HTTP(S)_PROXY`，实测：把 `https_proxy` 指向死地址仍直连成功，加上该启动参数才会真的走代理；
  而该参数是 Node 启动参数，原先的 `dsh.extraArgs` 只能拼在 `dsh web` 之后，无法生效。
- **启动总超时可配** `dsh.startTimeoutMs`（issue #23）：默认由 15 秒放宽到 **45 秒**
  （Windows 冷启动实测 17–23 秒），可配区间 5000–600000 毫秒。

### 修复

- **面板里点击文件不转发到 VS Code 编辑器**（issue #22）：DSH 把文件名内联渲染成 CSS Module
  **哈希类名**（实测 `fileMention_kcgor_304`），而桥接用 `classList.contains('fileMention')`
  判断，恒为 false，导致转发整体失效；且取值顺序把 `aria-label`（本地化动作文案，如
  「打开 <路径>」）当成路径。现改用稳定选择器（`button[class*="fileMention"]` /
  `[data-produced-files-row] button[title]` / `[data-presented-file] button[title]`，
  并排除 `aria-haspopup` 的宿主原生菜单按钮），解析时 **`title` 优先**，
  `aria-label` 仅在能抽出引号包裹的路径时兜底，覆盖聊天正文文件名 / 「本轮文件改动」芯片 /
  present 交付卡片三类入口。
- **桥接包被写进 DSH Desktop 私有命令目录，导致桌面下次启动失败**（issue #20）：
  `resolveNpmGlobalNodeModules()` 把「`dsh.cmd` 所在目录」当成了 npm 全局 `node_modules` 根，
  于是桥接包被复制进 `%APPDATA%\DSH Desktop\host-commands\desktop\bin`——该目录被 DSH Desktop
  以硬断言独占（只允许它自己的 `dsh.cmd`），多一个条目就让桌面启动报
  `command runtime directory contains unexpected entries`。现改为：从包内入口向上寻找真正的
  `node_modules` 目录（找不到就放弃该目标），垫片目录返回 `<垫片目录>/node_modules`；
  并在写入前增加白名单校验——目标目录若已存在且含**非本扩展产物**，一律跳过（目录不可读时
  同样保守跳过），绝不往别人的私有目录里写。
- **`cordis.patch.yml` 桥接条目重复导致插件树崩溃**（issue #19）：文件里出现两段
  `# dsh-vscode-bridge: begin/end` 时（旧版本残留 / 多窗口并发激活），DSH 侧同一 id 多条
  `insert` 会让插件树崩溃，用户必须手工删除重复项才能进入。安装器现在会自愈去重：
  保留首段、删除后续段落，并保留用户自己的其它条目与头部注释。

## [0.5.0] - 2026-09-10

> **已于 0.4.2 撤回**：本节列出的上下文联动、右键菜单命令与工作区自适应均已在 0.4.2 中移除
> （见上方 0.4.2「撤回」章节）。此处保留原始记录以便追溯。

### 新增

- **编辑器上下文联动（原 PR #11 落地）**：面板顶部上下文工具条显示当前文件，提供「加入上下文」按钮与「自动跟随」开关（设置 `dsh.context.autoFollow` / `dsh.context.followDebounceMs`，自动跟随时防抖 800ms 并注入到当前项目下最近活动的会话，无则新建）；编辑器右键 / 资源管理器右键 / 编辑器标题栏右键菜单（加入上下文 / 用 DSH 询问 / 发送选区）；切换 VS Code 工作区时自动以新项目为工作目录重启 DSH 服务，并幂等注册 DSH 工作区。
- 新增命令：`dsh.addFileContext`、`dsh.askAboutFile`、`dsh.sendSelection`、`dsh.addPathContext`、`dsh.askAboutPath`、`dsh.openContextPanel`。

### 变更

- **上下文注入适配 DSH ≥0.1.2（本版重点）**：API 客户端支持两代线格式——0.1.2 的斜杠端点（`POST /api/session/prompt`）与 `payload.args.<参数名>` 包装（list 用 `_request`、其余用 `request`），遇 404 自动回退 ≤0.1.1 的点分端点并在实例内缓存判定；补齐 `session/prompt` 契约必填的 `requestId`（缺失会被网关以 `gateway/input-invalid` 拒绝，实测确认）。
- **经本地代办注入（鉴权）**：上下文注入请求改走扩展的本地代办代理（`127.0.0.1` 随机端口），由代办注入会话 cookie 并适配 `/api` browser-trust fence——与面板同一条鉴权链路，无需单独维护 cookie；面板尚未完成登录时最多等待 5 秒再提示，避免刚打开面板即报错。
- 合并 PR #11 分支（解决与 0.4.0 的 17 个文件冲突：鉴权接线/工具条渲染/配置项/文档/测试双侧保留）。
- 版本升至 **0.5.0**（扩展与桥接版本同步，防漂移测试强制）。

### 安全说明（上下文联动）

- 默认只注入**文件路径引用**（`上下文:当前文件 \`<相对路径>\`(仅供参考,无需回复)`），**不发送文件内容**；
- 仅「DSH: 发送选中内容」会把选中的代码发送到会话，且必须由用户主动触发；
- 自动跟随默认**关闭**（`dsh.context.autoFollow=false`），开启后也只发送路径；
- 注入等价于以用户身份在会话里发消息，权限边界与用户在面板输入相同。

## [0.4.0] - 2026-09-10

### 修复

- **代码评审修复（合并前，桥接侧）**：① **同名图片旧缓存顶替新图**（Critical）——图片块与缓存的匹配改为「base64 精确匹配优先、文件名次之」，且视觉模型成功路径立即消费本条消息的缓存，杜绝同会话重复上传同名文件时把旧图字节落盘、静默发错图；② **排队场景误删图片**——下一条消息只删除「更早批次」、保留最新一批（DSH ≥0.1.2 的 queue 模式允许模型仍在跑时继续发消息，全删会删掉模型尚未读取的图），TTL 由 45 秒放宽到 5 分钟兜底；③ **重发失败不再丢缓存**——缓存消费移到重发成功之后，用户重试仍可降级；④ **Windows 卸载残留**——卸载钩子补传 npm 全局 node_modules，清理 `%APPDATA%\npm\node_modules\dsh-vscode-bridge`；⑤ globalState 写入失败兜底（不再产生未处理拒绝）。新增 3 组回归测试（0.1.2 线格式全链路、同名旧缓存顶替、批次保留最新），并更新「看完即删」用例语义。
- **图片降级（模型不支持图像输入时自动改为路径转发）在 DSH ≥0.1.2 上失效**（用户实测：无法发送图片、只在页面弹「当前模型不支持图片」）。根因是 0.1.2 的三处线格式变更让桥接的拦截条件全部不命中：① RPC 端点由点分改为斜杠（`session.prompt` → `session/prompt`）；② 业务字段由 `payload.content` 改到 `payload.args.<参数名>`（prompt 的参数名是 `request`，list 是 `_request`）；③ 拒绝码由 `attachment-error` 改为 `session/attachment-invalid`（子代理为 `subagent/attachment-invalid`），`details.reason` 仍是 `MODEL_DOES_NOT_SUPPORT_IMAGES`。
  修复：桥接新增**端点名归一化**与**两代请求解包**（自动定位 `payload.args.request.content`），拒绝判定兼容三种错误码且要求 reason 精确匹配（不误判图片超限等其它附件错误），重发时**原位写回** `args.request.content` 并保留 `requestId`/`sessionId`/`mode`/`clientTimeZone`（不改动原请求体对象）。已用真实 dsh 0.1.2-rc.1 验证：新格式重发请求被服务端正确解析（返回 `session/not-found` 业务错误而非 400/404），旧点分端点已 404。

### 新增

- **适配 DSH ≥0.1.2 的浏览器鉴权（方案 A：本地代办代理 + 会话自动兑换）**。0.1.2 起 DSH 默认开启一次性 token 鉴权（启动打印 `dsh web: http://127.0.0.1:<port>/?token=…`，未登录一律 401），且会话 cookie 为 `SameSite=Strict`——VS Code 面板 iframe 与 DSH 服务跨站，浏览器不会在嵌套 iframe 中回送该 cookie（真实 Chromium 三种顶层形态实测），直接内嵌不再可行。0.4.0 的完整适配：
  1. **探测识别鉴权态**：401/403（body 含 `dsh web` 特征）判定为「DSH 在运行、需要登录」，不再是「端口被其他程序占用」——修复升级后「服务 15 秒内未就绪 / 端口占用」连环误报（issue #12）；
  2. **启动网址自动捕获**：解析子进程 stdout 的 `dsh web: …/?token=…` 行（容忍 LAN 后缀与跨 chunk 分片；日志打码 token，零明文）；
  3. **会话兑换与持有**：用启动网址向 DSH 完成一次 303 + 签名 cookie 兑换，cookie 存扩展私有存储（按 host:port 分条、记录过期时间、30 天有效且服务重启不失效；过期自动清理）；
  4. **本地代办代理**：面板 iframe 改经扩展内 127.0.0.1 随机端口代理访问 DSH——代理全流量透传（上传大文件、SSE 流、WebSocket 升级）、重写 Host 为真实 DSH 地址并注入会话 cookie、剥离上游 set-cookie、无会话时明确 503；**自启场景全程零手工**；
  5. **外部启动场景登录引导页**：检测到「DSH 在运行但扩展没有会话」时面板显示引导页，粘贴一次启动网址（校验 host:port 与服务一致后兑换）即可，30 天一次；
  6. 「复制网址」「在浏览器打开」改用带 token 的启动网址（外部浏览器打开即可完成登录）。

### 修复

- **修复 issue #13：WSL Remote 窗口白屏 + 桥接握手必失败**（五处叠加根因全部处理）：
  ① 握手与回执转发的 `postMessage` targetOrigin 不再用 iframe.src 推导的 origin（webview service worker 会重写 iframe 真实 origin，具名 targetOrigin 直接抛错），改 `'*'` + 来源窗口/来源 origin 双重校验（兼容 `vscode-webview://` 重写形态与 127.0.0.1/localhost 互换）；
  ② CSP `frame-src` 由最终 iframe 地址单一推导，杜绝「iframe 已换地址、CSP 仍放行旧地址」的白屏；
  ③ WSL 与 SSH Remote 分开归类：WSL 的 vscode-server/dsh 同在一台 WSL 内，靠 localhost 转发直连，不需要（也不支持）asExternalUri 隧道——WSL 窗口默认可用、不再被「SSH Remote 支持未开启」占位页拦死；
  ④ 握手 hello 循环不再依赖 iframe `load` 事件（webview 内毫秒级加载会错过事件），脚本执行即启动，收到回执前每 250ms 重发、最长 15 秒；
  ⑤ 握手超时按远程分类放宽：SSH Remote/容器 15s、本地/WSL 5s（原 3s 对远端全链路必超时）。
- **登录引导页脚本修复**：与公共按钮脚本共用同一 `vscode` 实例（顶层重复声明 `const vscode` 会使页面脚本整体失效），并加防回归测试（每个占位页 `acquireVsCodeApi` 恰好声明一次）。
- **会话/代理异常兜底**：兑换网络异常不卡加载页（3 秒自动重试，仅服务仍就绪时）；外部服务判定前给 2.5 秒启动网址宽限（stdout 打印晚于 HTTP 就绪），消除「需要登录」页闪现；代理启动失败记日志并复位可重试。
- **代码评审修复（合并前四处置）**：① 旧版兼容回归——代理对「服务就绪但无会话」改为**直通转发**而非 503（≤0.1.1 无鉴权 DSH 照常可用）；② **401 自愈**——上游 401 透传的同时触发会话失效信号，扩展自动丢弃失效 cookie 并重新判定（自启场景自动重兑，外部服务落到登录引导页），不再永久卡 401 页；③ 登录引导页支持粘贴**裸地址**（外部启动的 ≤0.1.1：探测 200 即无鉴权直接可用；带鉴权服务会提示需完整 token 网址）；④ 代理 stop/start 竞态闭合（停用窗口不再泄漏监听与 WebSocket 上游连接）。

### 其他

- 版本升至 **0.4.0**（扩展与桥接版本同步，防漂移测试强制）。

## [0.3.1] - 2026-08-24

### 修复

- **修复「商店更新到 0.3.0 后仍无法上传图片、弹旧报错」**（实机用户反馈）。根因：桥接版本与插件版本统一后，安装器此前只按「版本号不一致」决定重装；若用户机器上残留的是**旧代码的 0.3.0 桥接**（早期有 bug 的版本，会把被拒响应透传并弹「图片已保存为文件路径…」提示），新包桥接也是 0.3.0 → 版本一致 → **跳过重装 → 继续跑旧代码**。修复：① 安装器新增**内容一致性校验**——随附 `client.js` 与已装 `client.js` 字节比对，不一致即强制重装（不再依赖版本号）；② 版本升至 **0.3.1**（扩展+桥接统一）触发所有旧桥接重装；③ 握手回执携带桥接版本，扩展日志显示 `[bridge] handshake ok (bridge v0.3.1)`，一眼确认页面跑的是哪份代码。

## [0.3.0] - 2026-08-20

### 变更

- **右上角图标改为「原鲸鱼 + 白底」**（`assets/whale-icon-bg.svg`）：原图标为纯黑填充（`#000000`），在深色主题的编辑器标题栏上几乎不可见。现给原鲸鱼加白底圆角背景，明暗主题下都清晰可辨；**左右侧边栏容器图标保持原始 `assets/whale-icon.svg` 不变**（曾尝试明暗双主题变体，侧边栏渲染异常且用户不满意，已回退并删除变体文件）。
- **卸载扩展时自动清理桥接**：`package.json` 新增 `uninstall` 钩子（`node ./out/uninstall.js`），VS Code 卸载扩展时自动从 DSH 用户目录移除桥接包并按 begin/end 标记还原 `cordis.patch.yml`（尽力而为，不影响卸载流程；仍可用 `DSH: 卸载桥接` 手动移除）。
- **桥接版本与插件版本统一**：二者始终一致（一同随插件包发布到商城），新增回归测试防漂移（bridge-client 版本 === 插件版本，且握手日志随版本号）。

### 修复

- **修复 issue #6：macOS 无法 Cmd+Z 撤销**。根因：VS Code 吞掉嵌套 iframe 内快捷键，且 DSH 输入框为 React 受控组件、原生撤销栈为空，`document.execCommand('undo')` 失效且按键已被桥接接管。桥接现为每个可编辑元素维护**手动撤销/重做栈**（`beforeinput` 记录改动前值、连续输入按 400ms 归组为一条记录，上限 100 条；原生撤销可用时优先原生、失败时手动兜底），并覆盖 Cmd+Shift+Z / Ctrl+Y 重做。配套桥接升至 `0.3.5`（触发强制重装），握手诊断 `handshake ok, v0.3.5`。

### 新增

- **SSH Remote 支持（可选）**：远程连接时可在远端运行 dsh，并经 VS Code 隧道在面板中打开。
  新增设置 `dsh.remote.enabled`（默认 `false`）。开启后：扩展在远端宿主管控 dsh（复用优先、自动启动兜底），
  用 `vscode.env.asExternalUri` 建立本地↔远端端口隧道，展示、复制网址与浏览器打开均使用隧道本地 URL；
  关闭时远程窗口显示引导占位页，不启动远端服务。声明 `extensionKind` 优先在工作区（远端）运行。
- **编辑器右上角 DSH 图标**：`editor/title` 贡献 + `dsh.openFromTitle` 命令，点击在编辑器标签栏右上角图标
  打开右侧辅助侧边栏面板（与 Claude Code 同位置）。
- **对话框自由上传图片**：模型无视觉能力时不再报错——桥接客户端在附件加入/拖拽/粘贴时捕获图片字节并去重缓存；
  发送被服务端以 `MODEL_DOES_NOT_SUPPORT_IMAGES` 拒绝后，自动把图片经扩展宿主缓存到工作区，
  把图片改为「地址（绝对路径）」随消息重新发出，模型据此自行用图像识别工具查看并正常回答，全程无感；
  页面卸载时清理缓存文件；新增设置 `dsh.image.fallback`（默认 `true`）。普通浏览器/未握手时行为与之前完全一致。
- **新增设置**：`dsh.openInBrowser`（默认 `false`，关闭即默认传 `--no-open`）、
  `dsh.remote.enabled`（默认 `false`）、`dsh.image.fallback`（默认 `true`）。

### 修复

- **dsh 新版默认弹浏览器**：启动 `dsh web` 默认追加 `--no-open`（DSH 上游 `openBrowser` 默认 true），
  不再自动打开浏览器；需要时用 `dsh.openInBrowser=true` 恢复原行为。
- **兼容不支持 `--no-open` 的旧版 dsh（验收修复）**：启动崩溃并伴随换端口级联的问题根因——旧版 dsh 的
  commander 不识别 `--no-open`，报 `unknown option` 后退出且被误判为“端口被抢占”。现用 stderr 识别该根因，
  本次会话自动去掉 `--no-open` 并**原端口**重启，不再陷入换端口级联。
- **图片自由上传真正生效（验收修复）**：① 桥接包版本升至 `0.3.0`，安装器据此对旧装桥接强制重装（此前版本未变不会刷新页面里的桥接代码）；② RPC 线格式对齐——DSH 请求体为 `{ rpcId, payload }`，拦截改按 `payload.content` 判定并按 `{rpcId, payload}` 重构重发；③ 图片落盘 cwd 增加工作区根兜底（此前未传 cwd 会拒绝写入）。注意：图片降级需在**打开工作区文件夹**的窗口内使用（缓存文件落在工作区根）。
- **图片降级重发重构为「无感直发」（本轮验收修复）**：此前被拒响应原样透传给 DSH，导致消息不发且弹「当前模型不支持图像输入」报错。现改为：图片落盘后，协议层用「原文 + 图片：<绝对路径>」重构请求重发，并用**重发成功响应顶替被拒响应**交回 DSH——用户看到的是图片照常发送、模型正常回答，不再有任何报错或降级通知；被拒响应不再透传，`imageFallback` 通知消息与弹窗一并移除（改为 DevTools 诊断日志）。无落盘（未打开工作区）时仍保留原生报错，绝不吞错误。
- **桥接包版本升至 `0.3.1`（交付修复）**：上一版 vsix 已给用户装过桥接 `0.3.0`，新 vsix 若仍随附 `0.3.0`，安装器会判定「版本一致、无需重装」，导致用户侧继续跑旧的降级逻辑、复测必失败——现升至 `0.3.1` 强制安装器覆写旧包；握手诊断日志同步为 `handshake ok, v0.3.1` 供 DevTools 确认新桥接已加载。
- **图片降级三项验收修复（按实机反馈）**：① **只降级本条消息实际包含的图片**——按消息内的图片块顺序（图片一、图片二…）匹配已捕获缓存（文件名/数据双重匹配），不再把历史上传的全部图片反复引用进后续消息；已用过的缓存立即消费移除；② **图片按上传/发送顺序标注** `图片一：<路径>`/`图片二：<路径>`，多图顺序一目了然；③ **临时图片随对话终止清理**——新建/删除/切换会话时，删除上一对话已落盘的工作区临时图片（页面卸载与扩展停用清理保留）。配套将桥接升至 **`0.3.2`**（用户已装 `0.3.1`，必须再升版本触发强制重装），握手诊断同步 `handshake ok, v0.3.2`。
- **临时图「模型看完即删」（按实机反馈重构清理语义）**：每条消息的临时图按「批次」管理——① 同会话发出**下一条消息**时立即删除上一批（此时模型已读完该图并给出回答）；② 若不再发消息，TTL（默认 2 分钟）**自动删除**兜底；③ 会话新建/删除/切换、页面卸载、扩展停用、手动命令等触发全部保留。磁盘上任何时刻最多只有“当前刚发、可能正在被模型读取”的一批图，杜绝占用与隐私残留。桥接升至 **`0.3.3`**（强制重装），握手诊断 `handshake ok, v0.3.3`。
- **临时图清理再加两层兜底（按实机反馈）**：① **孤儿扫描**——VS Code/扩展重启会让内存注册表丢失、旧 `dsh-imgcache-*` 成为无人追踪的孤儿（现有按注册表清理找不到）；现于扩展激活时按工作区根目录扫描，只删本扩展专属命名空间（`dsh-imgcache-*` 白名单）的残留；② **手动命令 `DSH: 清理图片缓存`**（`dsh.cleanupImageCache`）——随时一键删除注册表缓存 + 扫描清理孤儿。这两层都**不依赖注册表**，解决“重启/关闭后仍残留”的根因。
- **右上角图标改为鲸鱼图标（验收修复）**：`dsh.openFromTitle` 图标由辅助侧边栏 codicon 改为扩展自带 `assets/whale-icon.svg`。

### 其他

- 桥接消息协议扩展：`saveImage` / `deleteImages`（含握手转发与扩展宿主落盘/删除，
  均为白名单 + 路径安全防护）。
- 回归：既有 v0.2.4 功能（本地面板/双侧栏/命令/状态栏/桥接/端口回退/退出清理/双语）全部保留并有回归测试覆盖。

## [0.2.4] - 2026-08-19

### 修复

- **macOS 上聊天内容无法复制/粘贴/右键（issue #3）**：VS Code 在 macOS 上会吞掉嵌套 iframe 内的 `Cmd+C` / `Cmd+V` / `Cmd+A` 等标准快捷键与右键菜单（上游 bug [microsoft/vscode#129178](https://github.com/microsoft/vscode/issues/129178) / [#180234](https://github.com/microsoft/vscode/issues/180234)，官方未修复）。桥接包在握手后接管这些操作：
  - 捕获 `keydown`，识别 `Cmd/Ctrl+C/V/X/A/Z` 与 `Shift+Insert`，优先用 `document.execCommand` 模拟（此方案由 Flutter DevTools 团队在同类场景验证有效）；
  - **复制/剪切兜底**：`execCommand` 不可用时，把选区文本经剪贴板写桥接交给扩展宿主写入系统剪贴板；
  - **粘贴兜底**：新增剪贴板读取桥接（`vscode.env.clipboard.readText`，无 webview 权限限制），把剪贴板文本插入焦点输入框（textareas 兼容 React 受控组件）；
  - **右键菜单**：捕获 `contextmenu` 弹出自定义菜单（复制/粘贴/剪切/全选/撤销/重做），不再依赖 VS Code 的原生菜单；
  - 未握手（普通浏览器）时保持原生行为完全不变。

## [0.2.3] - 2026-08-17

### 修复

- **DSH 侧栏内代码块「复制」无反应**：双层修复剪贴板在 VS Code 内嵌跨源 iframe 中失效的问题：
  - 给内嵌 DSH 页面的 iframe 显式声明 `allow="clipboard-write"`；
  - 桥接包接管 DSH 页面的 `navigator.clipboard.writeText`：复制文本经面板转发给扩展宿主，由 `vscode.env.clipboard` 写入系统剪贴板，绕开 VS Code 对 webview 跨源 iframe 剪贴板 API 的权限拦截；桥接禁用/未安装时保持 DSH 原生行为不变。

# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.2.2] - 2026-08-17

### 修复
- **Windows 下服务启动失败（全局 dsh 场景）**：修复 Windows 上「已全局安装 dsh，插件却报未找到 dsh / 服务启动失败」的完整问题链：
  - Windows 改用 `node <bin.js>` 直跑 dsh 入口，规避 spawn `dsh.cmd` 批处理 shim 的 EINVAL；
  - 桥接包安装到三个位置（web profile、profiles 根、npm 全局 node_modules），覆盖 VS Code 扩展宿主进程的模块解析链；
  - 桥接 host 插件改为**零外部依赖的函数式插件**，不再 import `@deepseek-ai/cordis`——npm 全局安装布局下该依赖嵌套在 dsh 包内部，顶层解析不到会导致整个插件树加载失败；
  - 安装器比对桥接包版本，升级插件时自动刷新旧版桥接包；
  - Windows 下改用系统 PATH 中的 `node.exe` 直跑 dsh 入口，不再使用扩展宿主的 `process.execPath`（Electron 的 Code.exe）——Electron 运行时缺少 dsh loader/HMR 依赖的系统 Node 内部特性，会报 `--expose-internals is required` 并崩溃。
- 子进程因端口被残留 dsh 实例占用而崩溃时，自动探测并复用现有服务，不再误报启动失败。
- 启动期间端口被其他程序抢占（如 WSL 与 Windows 共享 localhost 端口、WSL 侧 dsh 慢启动竞态）导致崩溃时，自动改用第一个空闲端口重启，不再报启动失败。

### 新增
- **端口占用自动替换**：`dsh.port` 被其他程序占用时，自动改用第一个空闲端口（仅本次会话临时生效，不修改设置），并弹窗告知临时端口。
- **日志增强**：日志带时间戳与环境信息头（扩展/VS Code/dsh/Node 版本、平台、关键配置）；记录实际启动命令；新增 `DSH: 复制日志` 命令一键复制完整日志用于问题报告。

## [0.2.1] - 2026-08-16

### 修复
- 构建前清空 out 目录，消除删除文件后的产物残留（测试数统计失真）
- 握手 token 改用 crypto 随机数（不可预测）
- retryBridge 失败路径兜底，消除未处理异常

### 改进
- 扩展改为按需激活，减少 VS Code 启动负担
- 新增 GitHub Actions CI（typecheck + 测试 + 打包）
- 新增 Issue/PR 模板与贡献指南
- README 英文主版 + 中文版（README.zh.md，顶部语言互链）

## [0.2.0] - 2026-08-15

### 新增

- **桥接与工作区联动**：通过官方扩展点桥接包，面板与 VS Code 之间新增两项联动能力：
  - 面板内点击外链，在系统默认浏览器中打开；
  - 面板内点击文件路径，在 VS Code 中打开对应文件。
- **桥接命令**：新增 `DSH: 重试桥接安装` 与 `DSH: 卸载桥接` 命令。
- **桥接设置项**：新增 `dsh.bridge.enabled`（默认 `true`）、`dsh.workspaceRootIndex`（默认 `0`）、`dsh.bridge.silenceWarning`（默认 `false`）。

### 移除

- **工作区自动同步**：移除打开面板时自动把 VS Code 工作区同步为 DSH 工作区的联动能力（用户决定放弃）。

### 修复

- **spawn 工作目录兜底**：自启 `dsh web` 时按 `dsh.workspaceRootIndex` 解析工作区根目录作为子进程工作目录，多根工作区不再错误落点。

### 降级与警告

- 桥接未生效时面板完全可用，仅两项联动不可用；插件启动时会弹一次降级警告，可「重试安装」或「不再提示」。

## [0.1.0] - 2026-08-15

### 新增

- DSH 网页界面在 VS Code 侧边栏内嵌显示，支持左右双侧栏入口。
- 服务自动探测 / 启动 / 复用与状态栏四态指示。
- 异常兜底提示页与一键重连、双语界面、退出清理、回环地址安全边界。
