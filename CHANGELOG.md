# 变更记录

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。工具数量与接口以 README 为准。

## [2.6.0] — 2026-11-30

面向真实网站接口调研的快捷操作，工具数由 44 增至 49。

### 新增

- `network_wait`：按 URL、方法、`sinceSeq` 等待完成的请求并直接返回脱敏契约，不再反复 list/detail。
- `network_contract`：保留真实字段名与参数结构，递归遮蔽认证头、密码、MFA 种子和验证码。
- `request_replay`：当前页面同源重放，默认 dry-run；写请求显式授权，禁止修改 URL、Cookie 和 Authorization。
- `click` 文本定位：`text` / `withinText` / `exact` / `scope` / `waitText`，普通 span 和自定义开关也可操作，歧义不盲点。
- `inspect_form`：可见弹窗/抽屉的紧凑控件摘要，支持 iframe，密码值始终不返回。
- `tab_workspace`：从现有页面创建并诊断自动化标签页，保留源页面和登录态。
- `record_start(captureNetwork:true)`：生成步骤—接口关联报告，保存结构化数据与 `<name>.report.md`。
- `network_list(sinceSeq)` 与 `state.cdpAttached`：支持增量观察与调试器状态判断。

### 安全行为变更

- `network_detail` 请求/响应正文默认脱敏；`rawBody:true` 才返回或落盘原文，`rawHeaders:true` 不再同时暴露正文秘密。
- 契约、重放结果与调研报告统一脱敏；二进制正文不进入契约和报告。
- 脱敏覆盖面扩大：URL query 与 hash 中的票据/会话/验证码/OAuth code（含百分号编码键）、表单值内嵌的编码 JSON、multipart 敏感字段（含单引号 name 与截断末段）、裸 JWT 与 Bearer 值（含普通头值）、无引号键 JSON 均被遮蔽；录制 note 与错误消息输出前同样脱敏。`auth/pin/code` 按词边界判定，不误杀 author/shipping/spinner 等业务参数。
- `request_replay` 不再随重放发送认证类请求头（x-api-key、cftk、CSRF 等），Cookie 仍由浏览器携带；dry-run 以 `maskedHeadersSent` 明示被剔除的头，审查与实际发送一致。
- 正文脱敏先截断后处理并设 256 KB 硬上限，正则改为锚定写法，超长 minified JS/base64 响应不再卡死 service worker；multipart 改为按 boundary 逐段线性扫描（无嵌套量词），敏感段无论头行多少、name 后是否带 filename 尾参一律遮蔽值，恶意头堆叠正文毫秒级完成。内嵌 multipart（服务端回显、JSON 字符串包装、双层网关包装、同行前缀 + 闭合行尾随字符）先于键值正则处理，network_detail 展示/saveTo、network_contract 与报告 note 三路径同口径遮蔽；转义还原逐字符处理 \\、\t、\uXXXX，普通段值的字面反斜杠不被加倍。camelCase 复合秘密键（pinCode/authCode）与非法 JSON 退化路径的转义嵌套键同样遮蔽；auth/pin/code 按词边界判定，不误杀 author/shipping/spinner/shoppingCode 等业务参数；one-time-code 在 URL/kv 与字段判定同口径。

### 已知边缘（记录备查，不阻塞）

- hash 值含字面 ` & ` 或 `%26` 时展示层可能失真（秘密仍遮蔽，无泄漏）。
- 值内嵌 kv（`q=token=abc`，token 前是 `=` 而非分隔符）与双层转义 `\\"code\\"` 暂不覆盖。
- `isSecretField` 的 hint 跨字段空格拼接可能组合命中（过度遮蔽方向，安全侧）。
- `withinText` 作用域容器比较为 O(候选²×12 层)，千级同名候选的极端页面可能秒级同步阻塞；常规页面（<100 候选）<40ms。
- multipart 无引号 `name=password`（RFC token 形态）与 `name = "password"`（等号带空格）不匹配；真实浏览器 FormData 恒产生带引号紧凑形态，仅畸形/手工构造正文可达。值内嵌完整 delimiter 行时 split 切段尾段原样保留（该值本就不合法，失真方向）。
- 超 256KB 正文的 saveTo 兜底只保留头部且不跑脱敏（contract 路径对 bounded 头部仍遮蔽），超限场景三路径口径有差异；detail 默认 bodyLimit 截断点恰落在 JSON 包装 multipart 值内部时，值前半可能放行（saveTo 全量路径安全）。

### 评审修复

- `network_wait` 只统计已完成请求，目标不被后续大量 pending 挤出窗口；扩展侧超时预算与 schema 的 120 s 上限对齐。
- `record_stop` 报告正文回收并发化（8 路），超时预算提升至 120 s，慢 CDP 下不再连 steps 一起丢；无 name 无 saveTo 时报告 markdown 直接随结果返回。
- `withinText` 沿祖先链（含 Shadow DOM host）定位作用域容器，深层嵌套不再失效；body/html 永不作为点击候选。
- `inspect_form` 对 type=text 的秘密/验证码字段（name/id/aria-label/autocomplete 命中敏感词）也只回 `hasValue`；字段数恰好等于 maxFields 时不误报 truncated。秘密字段判定统一到 `text-utils.isSecretField`，`read_page` 与录制器同口径：type=text 的票据/PIN/授权码字段 read_page 只报告 `••••`，录制存 `{{字段名}}` 占位符、回放经 variables 注入，明文不进 flows JSON。
- 重放 overrides 禁止 `__proto__/constructor/prototype`，存在性检查改用 own-property，继承键不能注入新字段。
- `click(waitText)` 超时错误注明"已点击"，避免模型重复提交。
- `record_delete` 一并清理 `.report.md`；`record_export_json` 附带报告文件。
- `network_list/network_detail` 的 URL 与新工具同口径脱敏。

## [2.5.0] — 2026-11-05

全量代码评审后的修复与增强。重点是**录制子系统**（2.4.0 主打功能实际多处不可用）、
**中文场景**（三个同类头部产品都栽过的 Unicode 坑，本仓库此前零防护）与
**结构化场景**（快照降噪、响应预算、ref 失效语义）。

### 修复 — 录制与 popup（阻断级）

- **录制点击漏录**：事件对象扩展（`{...e}`）会丢失原型 getter 上的 `type`，导致
  「点击落在非交互子元素上」这类事件被整类静默丢弃。`<button><span>提交</span></button>`
  这种结构在真实页面占多数——旧版本对它们几乎录不到点击。
- **导航后录制中断**：页面跳转后 recorder 不重新注入，跳转后的所有操作丢失且无提示
  （登录 → 跳转 → 后续操作为典型场景）。改用 `webNavigation.onCompleted` 逐 frame 补注入。
- **删除流程无效**：`record_delete` 报成功但文件仍在（扩展 fire-and-forget 发无 id 消息，
  relay 侧无 handler）。改为 relay 本地直删并返回真实结果；不存在的流程报「未找到」。
- **popup 流程面板基本不可用**：导出 GIF 按钮无 handler（必现「后台无响应」）、
  取消录制总显示成功但录制仍在继续、流程列表恒为空、步数恒为 0、停止录制不落盘。
  新增 popup 适配层，统一转换 MCP 形态；补齐 cancel/export/stop 的落盘与回执。
- **cssPath 选择器错位**：用同 tag 兄弟序号配 `:nth-child()`（按全部兄弟计数），父元素
  子节点 tag 混合时匹配到错误元素。改用 `:nth-of-type()`。
- **回放定位口径不一致**：录制文本截 120 字符、find 返回截 100 却要求全等（长标签必失败）；
  ariaLabel 与 frameId 也有同类问题。统一上限为 100 并加契约测试；frameId 改为排序偏好。
- **GIF 帧数无上限**：长录制的帧全部塞进单条 WS 消息，可撑出上百 MB 导致断连丢光录制。
  上限 60 帧，超限折半抽样（播放节奏由每帧时间戳决定，丢中间帧不影响时间轴），
  并在结果里明示丢弃帧数。

### 修复 — 正确性与隐私

- **read_page 泄漏密码明文**：`input[type=password]` 的值曾原样进入模型上下文与会话日志。
  现只输出「有值」标记（recorder 早已脱敏，此处口径已统一）。
- **read_page 行式结构可被撕裂**：属性值含换行/双引号时会把「一行一元素」撕成多行，
  令 ref 前缀与截断预算错位。
- **checkbox/radio 对 React 无效**：只派发 `change`，而 React 的 onChange 映射自原生
  `click`，导致 DOM 变了但组件状态没变、提交拿到旧值。改走 `el.click()`。
- **单中文字符按键静默无效**：`key` action 传单个中文/emoji 字符不产生输入却报成功；
  现自动改走 `insertText`，带修饰键时明确报错并给出正确写法。
- **回放绕过同标签页串行队列**：回放期间的点击/填表会与并发写操作互相踩踏；
  回放也纳入队列，并加超时预算内的主动收口（避免超时后循环在后台继续跑）。
- **本地工具被连接检查误拦**：Chrome 未连接时无法列出/导出/删除已有流程，
  而这些恰是排障时最需要的（纯本地文件操作）。
- **扩展 WS 来源校验**：任意网页可连本机 16789 端口冒充扩展、读取 cookies/storage 明文。
  现拒绝非 `chrome-extension://` 来源。替换旧连接时也会终止旧 socket（旧实现会让僵尸
  连接被心跳续命，且响应可能串线）。
- **spill 临时截图只在启动时清理**：长驻进程会持续累积；改为定时清理，并修同名覆盖。
- **密码流程改为占位符**：录制密码存 `{{password}}` 而非脱敏标记，回放时用
  `record_run` 的 `variables` 注入——凭据因此不进 flows JSON、不进 GIF、不进上下文。

### 新增 — 中文场景（同类产品普遍缺失）

- **Unicode 健壮性**：全链路对孤立 UTF-16 代理做防护（page 文本、网络正文、JS 结果、
  页面标题/URL 截断）。emoji、CJK 扩展 B 汉字、iconfont 私用区字符都不再被截成半个字符
  ——playwright-mcp、chrome-devtools-mcp、Stagehand 都因这个坑出现过「动作成功但响应
  序列化失败」。
- **零宽字符归一**：剔除零宽空格/连接符/ZWNBSP 与私用区图标字形。公众号、防复制站点
  在字间插零宽字符时，`find` 曾对肉眼可见的文本返回「未找到」。
- **IME 组合输入**：录制时不再把拼音中间态（如 `nihao`）录成独立步骤，contenteditable
  里的选词 Enter 也不会录成多余按键——中文输入的核心路径。
- **正文段落结构**：`get_page_text` 保留换行（旧实现把中文文章折成一整坨单行）。
- **流程名支持假名/谚文**：文件名校验从「仅汉字」放宽到全部 Unicode 字母数字，
  日文「ログイン」这类名字不再退化成 `flow` 并互相覆盖。

### 新增 — 结构化与效率

- **快照降噪**：移植 playwright 的 Distiller 规则（纯文本容器文本上提、删除与父名重复
  的子节点），实测同类页面行数减少约三分之一。守卫条件保证可交互元素绝不因此消失。
- **新元素标记**：与上一轮快照对比，本轮新出现的元素带 `*` 前缀，模型能看出操作后
  页面多了什么（弹层、Toast、动态列表项），无需反复整页重读。
- **响应总预算**：单次响应文本超过 80K 字符时，最长项落盘并回传路径 + 摘要 + 收窄建议，
  避免撞上 MCP 客户端的拒收上限。
- **文本续读游标**：`get_page_text` 支持 `start_from_char`，返回 `next_start_char`
  与总长，长文可分段读（比一次加大 `max_chars` 省 token）。
- **复合控件值域内联**：`select` 显示选项数与前几项、`range`/`number` 显示 min/max/step，
  减少填表试错。
- **ref 失效原因**：ref 失效时区分「从未分配（跨导航的旧快照）/ 已被回收 / 已脱离文档」，
  并给出「重跑 read_page 或 find」的可执行指引，替代笼统的 not found。
- **回放自愈**：定位失败时重新读取快照再试一次（只重试一次，避免掩盖真正的选择器失配）。
- **服务级 instructions**：随 MCP 握手下发三行工作流指引（批量行动 / 先取 ref 再动作 /
  导航后重读）。

### 其他

- 版本号改为单一真源（relay 从 `package.json` 读，扩展 manifest 由测试锁定同步）。
- 所有带默认值的工具参数在描述里写明默认值（此前多数只在代码里，模型看不到）。
- 修正 `state` 工具 `frames` 语义（原为 CDP 上下文数，现为真实 frame 数并单列上下文计数）。
- 清理重复实现：`utf8ToBase64` 三份合一、bridge 三段请求样板合一。
- `record_export_gif`/`record_export_json` 的 `saveTo` 明确为目录（传文件路径时给出正确
  用法），不再默认写到用户主目录。
- 端口占用时给出可操作提示（而非裸 EADDRINUSE 堆栈）。

### 测试

extension 300 → 408 例、relay 60 → 76 例。新增覆盖此前零测试的部分：`read_page` 的
无障碍树生成、`get_page_text`/`find` 的页面侧实现、表单写入的框架兼容时序、
popup 与 background 的消息契约、Unicode/零宽字符/IME 专项用例。
关键修复均经反向验证（还原缺陷后对应用例变红）。

## [2.4.0] — 2026-10-19

新增「操作录制 + GIF 动图导出」功能，面向京东运营等非技术用户的重复性任务自动化。

### 新增（7 个工具）
- `record_start` / `record_stop`：开始/结束录制，捕获 click、input、导航键、URL 变化等事件。`record_stop` 给 `name` 自动保存到 `~/.browser-mcp/flows/<name>.json`，同时合成 GIF 动图（`captureGif:false` 可关闭）
- `record_list` / `record_delete`：列出/删除已保存的流程
- `record_run`：按名回放，支持 `strict`（默认 true，单步失败即停）与 `stepDelayMs`（默认 300ms 节流）
- `record_export_gif` / `record_export_json`：单独导出 GIF 或 JSON 到自定义路径

### 新增（扩展 popup）
- popup 升级为三 tab 面板：状态 / 录制 / 流程。运营不打开 AI 客户端也能点插件图标开始录制、看录制进度、管理已保存流程
- 录制 tab：红点脉冲提示 + 已捕获步数 + 流程名输入框 + GIF 导出开关
- 流程 tab：每个流程一行卡片，显示步骤数、GIF 大小、录制时间，一键回放/查看 GIF/删除

### 实现要点
- **target 多路兜底定位**：录制时同时捕获 text / ariaLabel / placeholder / role / tag / cssPath，回放按 text → aria/placeholder → role+tag → cssPath 顺序匹配，页面改版也能活
- **事件驱动截图**：每个事件步骤触发一帧截图（960px JPEG 质量 70），点击前注入 2 秒消失的红圈高亮，帧与步骤天然对齐，体积比定时截屏小 90%
- **GIF 编码**：`gif-encoder-2` + `jimp` 纯 JS 方案跑在 Relay，无原生编译依赖；帧间隔钳制 200-1500ms，输出超 3MB 自动降到 720px 宽重试
- **自动插入 wait_for**：URL 变化后自动补 `navigate + wait_for network_idle`，点击后 DOM 变化自动补 `wait_for element`，回放稳定
- **密码脱敏**：录制时 `input[type=password]` 的 value 自动替换为 `<REDACTED>`，回放前由 AI 问用户
- **input 防抖**：连续输入 300ms 内合并为一步，只记最终值

### 修复
- relay 现在能应答扩展主动发起的 `flow/list` / `flow/load` 请求（popup 与 MCP 工具拉流程数据的通道）
- 录制激活失败：`chrome.runtime.sendMessage` 从 Service Worker 发不到自身，改用 `chrome.tabs.sendMessage(tabId, msg, {frameId})` 激活 content script 的 recorder
- 回放报 `Flow has no steps`：relay 的 `flow/load` 应答从 `{flow: ...}` 改为直接返回 flow 本体，与扩展侧 `flow.steps` 的访问路径对齐

## [2.3.0] — 2026-10-18

### 变更（破坏性）
- `network` 拆分为 `network_list` / `network_detail`：list 只保留过滤参数，detail 必须传 `seq`。
- `tabs` 拆分为 `tabs_list` / `tab_create` / `tab_close` / `tab_activate` / `tab_reload` / `tab_duplicate` / `tab_group`：每个工具只保留自己用到的参数。
- `emulate` 拆分为 `emulate_device` / `emulate_network` / `emulate_geo`：colorScheme 不再暴露，UA 覆盖归入 `emulate_device`，`reset:true` 由 `emulate_device` 承载。
- `computer` 的高频动作拆出为顶层工具：`screenshot` / `click` / `sleep`。`computer` 保留拖拽、悬停、区域缩放、右键、三击等高级用法。
- 截图工具 `saveTo` 存在且未显式传 `returnImage:true` 时，不再把 base64 图塞进上下文，只返回落盘路径。

### 新增
- `state`：一屏获取当前浏览器状态（活动标签 id/URL/标题、frame 数、待处理弹窗、网络缓冲、控制台错误数、拦截规则数）。
- `form_input_multi`：一次填写多个字段（最多 20 个），第一个失败即停止并报告。
- `click`：按 `ref`（优先）或坐标点击，支持双击/三击/右键。
- `screenshot`：独立截图工具，支持 `fullPage`、`region` 裁剪、`saveTo` 落盘。
- `sleep`：固定等待秒数。

### 改进
- Relay 启动时自动清理 `os.tmpdir()/browser-mcp/` 下超过 1 小时的临时截图，防止磁盘膨胀。
- 工具描述按拆分后的职责重写，总长度从 ~10 KB 降至 ~4 KB，减少每次会话的固定 token 开销。
- `computer` 描述新增引导：优先 `read_page → find → form_input → click via ref`，截图仅在需要视觉确认时使用。

## [2.2.3] — 2026-10-18

手测阶段发现并修复的问题，以及开发体验改进。

### 修复
- **`javascript_tool` 在声明 CSP 的页面完全失效**：页面自己的 `script-src` 会拦下内容脚本里的 `eval`。改为以 CDP `Runtime.evaluate` 执行（调试协议的求值不受页面 CSP 约束），子 frame 通过其主世界执行上下文执行。
- **子 frame 的 JS/DOM 操作报 Frame not found**：ref 前缀的 `f<N>` 是 `chrome.scripting` 的数字 id，而 CDP 用字符串 frameId，两者原先未打通。新增按 URL 与 `window.name` 配对的映射。
- **`file_upload` 无法操作子 frame 的上传控件**：改为在目标 frame 的上下文里取元素 `objectId` 再设置文件，天然支持 iframe。
- **约 1 MB 的 `bodyBase64` 返回 HTTP 413**：Relay 的 JSON 请求体上限从默认 100 KB 提到 8 MB。
- **多语句 JS 片段报 SyntaxError**：语法错误时改用 `async` IIFE 重试。

### 新增
- `POST http://127.0.0.1:3000/reload`：让扩展重新加载自身，改完扩展代码无需手动去 `chrome://extensions`。

## [2.2.2] — 2026-10-17

### 改进
- 三类高频调用错误改为可自纠错提示：`tabId` 校验失败与 id 不存在时附上当前标签页列表与获取方式；把其它工具的动作传给 `computer` 时，报错直接给出对应工具名。

## [2.2.0] — 2026-10-15

### 新增
- `get_page_text` 支持 `frameId` 定向提取与 `allFrames:true` 合并所有 frame。
- `javascript_tool` 支持 `frameId`，在指定 iframe 的上下文执行。
- `file_upload` 的 `ref` / `triggerRef` 支持子 frame（如 `f3.ref_7`）。
- `intercept_add` 新增 `bodyBase64`，可 Mock 图片等二进制响应体。
- 跨域 Mock 自动补 `access-control-allow-credentials`，带凭据的跨域请求也可 Mock。

### 变更
- `get_page_text`、`javascript_tool`、`file_upload` 的实现从 `background.js` 拆到 `lib/` 与 `tools/` 分层。

## [2.1.0] — 2026-10-15

### 新增
- `storage`：读写主 frame 的 `localStorage` / `sessionStorage`，IndexedDB 只读摘要。
- `intercept_add` / `intercept_list` / `intercept_remove`：按 URL 通配符拦截请求并 Mock、延迟或令其失败，支持 CORS 预检自动应答，规则存 session storage 并在 Service Worker 重启后恢复。
- `emulate` 扩展：设备预设（`iphone-15` / `ipad-air` / `pixel-8`）、自定义视口与像素比、地理位置、时区、语言，`reset:true` 一键还原。

## [2.0.0] — 2026-10-15

### 变更（不向后兼容）
- `tabs_context` / `tabs_create` / `tabs_close` 合并为 `tabs`（`list` / `create` / `close` / `activate` / `reload` / `duplicate` / `group`）。
- `read_network_requests` 由 `network` 取代（`list` / `detail`）。
- `read_page` / `find` / `form_input` / `computer` 自动覆盖所有 frame 并进入 open shadow root，子 frame 的 ref 带 `f<frameId>.` 前缀。

### 新增
- 同一标签页的写操作按 `tabId` 先进先出串行执行，排队上限 30 秒。
- 观测到的请求头 `authorization` / `cookie` 默认打码，`rawHeaders:true` 可关闭。

## [1.1.0] — 2026-10-10

### 新增
- 工具：`wait_for`、`handle_dialog`、`save_pdf`、`cookies`、`downloads`、`performance`（`metrics` / `trace_start` / `trace_stop`）、`emulate`（CPU 与网络限速、配色、UA）。
- 截图与页面树的 token 优化：按 CSS 像素缩放、坐标自动换算、无障碍树精简、超大图落盘。

## [1.0.0] — 初始版本

Chrome 扩展 + 本地 MCP Relay：`computer`、`read_page`、`find`、`form_input`、`navigate`、`javascript_tool`、`get_page_text`、`file_upload`、`resize_window`、`read_console_messages` 等基础工具。
