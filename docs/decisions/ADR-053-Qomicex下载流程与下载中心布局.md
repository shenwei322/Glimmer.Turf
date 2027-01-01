# ADR-053：移植 Qomicex 下载流程与下载中心布局

状态：接受（下载页子视图合并由 ADR-054 修订）

日期：2026-12-23

## 背景

`D:\Project\Qomicex.Tauri-main` 的下载体验由两段界面组成：

1. 下载管理中心（`src/pages/DownloadCenter.tsx`）：顶部标题/任务数与“清除已完成/失败”，状态 Tabs，按资源类型分组并持久化折叠状态；任务卡展示图标、名称、状态徽章、版本/加载器/时间、步骤列表或速度曲线、进度条、字节与文件进度、错误原文，以及暂停/继续/取消/重试/移除操作。任务元数据与历史持久化在 localStorage，后端进度通过事件更新。
2. 新版本下载流程（`src/pages/Instances.tsx` 的 `select-version` / `configure` 步骤）：筛选卡片（版本分类、搜索、排序、网格/列表切换、远程总数与筛选后计数）与卡片网格；选中版本进入独立配置页填写实例名、确认版本、选择加载器与版本，开始下载后跳转下载中心。

本轮开始前，`turf-launcher-web` 的下载页虽然已有“下载任务”视图、旧式任务卡和版本列表，但存在这些差距：任务元数据只在页面内存的 `Map` 中，切页即丢名称/分组/图标/创建时间；任务视图没有独立持久化，重开页面只剩后端记录；没有失败重试；任务卡步骤按百分比估算；版本下载用列表 + 安装弹窗，不是 Qomicex 的筛选卡片与两步式配置页。后端下载引擎、任务生命周期、暂停/继续/取消与事件协议已经可用，缺口主要在前端编排与界面。

Qomicex 为 GPLv3 项目；本项目只参考其行为、页面结构与交互约定，按本项目现有 React + 手写 CSS + CSS 变量 + lucide 图标栈独立实现，没有引入 Tailwind、morphicons 或参考项目代码依赖。

## 决策

1. **新增任务库 `src/lib/downloadTasks.ts`**
   - `DownloadTask` 在既有 `TaskProgress` 字段（taskId/versionId/instanceId/phase/doneBytes/totalBytes/doneFiles/totalFiles/speed/message/error）之上补充 `name/kind/group/status/progress/gameVersion/loader/loaderVersion/addons/createdAt/completedAt/icon/lastActivePhase/retry`。状态为 `queued/downloading/paused/completed/failed/cancelled`，由后端 phase 与 error 推导。
   - 使用 `useSyncExternalStore` 暴露 `useDownloadTasks()`；模块级 `watchProgress` 监听 `download://progress` 更新任务，结构变更立即写 `localStorage`，高频进度以 500ms 防抖写 `turf:download-tasks:v1`。
   - `ensureDownloadCenterStarted()` 首次进入下载页时加载本地任务并调用 `list_downloads` 对账。上次未结束的任务先标为失败“应用已退出，任务已中断”，若后端仍在运行同一 taskId 则用事件/列表恢复为进行中；若后端已无该任务则保留失败记录供重试或移除。
   - 发起方通过 `registerDownloadTask` 立即登记元数据并可附带 `retry` 描述符：版本安装（versionId、实例 id、隔离标记）、加载器安装（加载器 id/游戏版本/加载器版本/实例名/隔离标记）、单文件（原始 `startFile` 参数，含 URL、目标目录、文件名、SHA1、大小）。重试按描述符重放既有 `start_download` / `start_install_loader` / `start_file_download`，复用卡片并把状态置回排队中；失败时恢复失败态与错误原文。
   - 暂停、继续、取消、移除、清除分别调用既有后端命令；成功取消或移除时登记 `dismissedIds` 忽略旧事件，避免卡片被迟到事件复活。移除/清理终态任务同时调用 `clear_finished_downloads`，防止下次对账把后端仍保留的终态记录补回。
   - 分组固定顺序 `game → modpack → mod → resourcepack → shader → datapack → save → java → other`，标签为游戏/整合包/Mod/资源包/光影/数据包/存档/Java/其他。仅按缺失信息强制归入“其他”时可由后续事件消息线索修正为游戏或整合包，不默认成 Mod。
   - 步骤由 `stepsForTask` 按任务类型（原版游戏 4 步、加载器 4 步、整合包 5 步）与后端实际 phase/message 映射；文件类任务不展示步骤。`lastActivePhase` 保留暂停或失败前所在阶段，使步骤列表在非运行态仍能指向正确步骤。

2. **任务中心组件**
   - `src/components/DownloadTasks.tsx`：模块级 `TaskCard` 与 `TaskGroupSection`；状态 Tabs 为全部/下载中/已暂停/已完成/失败；顶部显示当前任务数。卡片操作：下载中可暂停/取消，已暂停可继续/取消，排队中可取消，失败且有描述符可重试，终态可移除。进度条按完成百分比 `scaleX`，进行中且无总量时显示不确定动画；失败/完成/暂停用语义色。步骤或速度图区保留参考布局：左侧步骤列表，右侧约 176px 速度曲线；没有步骤的文件任务只显示右侧速度图；完成态显示“已完成”，失败态显示已完成步数。
   - `src/components/DownloadSpeedGraph.tsx`：约 500ms 采样、40 点（约 20 秒）窗口的手绘 SVG 面积图，速度先归一化防 NaN，入图初始样本取当前速度；卸载才清空历史。
   - `src/components/InstallStepsList.tsx`：步骤状态图标与当前步骤百分比。
   - 分组折叠用 `hidden` 属性而非条件渲染，卡片保持挂载以保留速度曲线历史；折叠状态严格校验合法分组键后写入 `turf:download-groups-collapsed`，非法/损坏数据回退全部展开。卡片/分组组件定义在模块级，避免父级每次渲染产生新组件身份导致重挂。
   - 空状态使用虚线容器、下载图标与“前往下载版本”按钮；筛选后无结果区分“这个筛选下没有任务”。

3. **新版本下载流程 `src/components/GameDownloadFlow.tsx`**
   - 选择页：`下载新版本` 头部带返回、刷新；筛选卡片依次是版本类型标签（全部/正式版/快照/愚人节版/旧版 Beta/旧版 Alpha）、搜索框、排序下拉（推荐/最新发布/最早发布/名称 A-Z/名称 Z-A）、网格/列表切换按钮、远程版本数与筛选后数量。内容区为可滚动网格（宽屏 5 列，随窗口降为 4/3/2 列）或列表；卡片显示版本方块图标、版本号、类型徽章、发布日期与已有同名实例的小圆点提示。
   - 配置页：返回“重新选择版本”；实例名输入框默认取未占用的版本 id，加载器变化时在用户未手动改名前提下自动改为 `游戏版本-加载器-加载器版本`，重名追加 `-2`、`-3`。游戏版本只读展示图标、版本号、类型徽章与日期；加载器选择原版或 Fabric/Quilt/Forge/NeoForge/LegacyFabric/Babric/OptiFine/LiteLoader，选择后调用 `list_loader_versions` 优先推荐稳定版并禁用无版本/加载中的开始按钮。说明区明确将要下载的原版与加载器及实例名，底部取消/开始下载。
   - 开始下载：原版先登记任务卡（状态排队中）再调用 `downloadApi.start(versionId, name, isolated)`，加载器调用 `start_install_loader` 并登记返回的 taskId/loader/loaderVersion；成功 toast 并跳转任务中心，失败 toast 并把原版任务置失败保留重试。启动后由全局进度事件驱动卡片。
   - 愚人节判定：`isAprilFoolsVersionId` 使用已知愚人节 id 集合；仅快照且在 4 月 1 日发布时也按愚人节处理。4 月 1 日的正式版（如 26.1.1）保持正式版，修正旧的仅按日期误判。

4. **下载页导航整合 `src/pages/DownloadPage.tsx`**
   - 默认进入任务中心；任务页头部为标题/任务数与“下载版本 / 社区资源 / 清除已完成失败”。选择页头部为“下载任务 N / 社区资源 / 刷新”。点击“下载版本”或资源页左侧的“原版游戏”进入新版本流程；“社区资源”进入既有的资源浏览页。
   - 删除原版本列表页与游戏安装弹窗及其状态/函数（`taskMeta`、`renderVersionCard`、`openDetail`、`loadLoaderVersions`、`installLoader`、`startFromDetail`、旧分页/骨架组件、旧确认弹窗等），避免两套版本下载界面并存；资源浏览、搜索筛选、收藏、详情与安装仍复用原有代码。
   - 资源安装与“仅下载文件”改为通过 `registerDownloadTask` 登记元数据、真实文件分组和重试描述符；社区资源安装与单文件下载的原有行为与任务 id 规则保持。整合包安装开始后关闭详情并跳到任务中心，安装完成 toast 与刷新实例保留。
   - 任务卡样式与版本筛选/配置页样式追加到 `src/styles/pages.css` 的独立段落，沿用现有设计变量与按钮/输入/Select/SearchField 组件，不引入新依赖、新权限或远程资源。

5. **文档**：新增本 ADR，更新 `README.md` 下载页说明与下载章节，并在 `docs/README.md` 登记索引。

## 后果

正面：

- 任务管理页和版本下载流程在信息架构、布局与交互上对标 Qomicex：状态筛选、固定分组折叠、任务卡细节、速度图、两步式版本选择/配置。
- 任务历史与元数据跨路由切换与重启保留；原版安装、加载器安装与单文件任务失败可原地重试；暂停/继续/取消仍复用后端已经过真实测试的任务状态机与清理逻辑。
- 保留本项目轻色毛玻璃主题、lucide 图标与既有组件体系，不引入 Tailwind、图标动画库或新的依赖。

负面影响与残余风险：

- 后端任务表与续传位图仍在内存，应用退出后进行中的下载不能继续；前端只保留中断记录并允许按描述符重新发起，已下载数据靠后端落盘复用。这不是 Qomicex 完整后端持久队列的移植。
- 任务步骤由 phase/message 推导，不是后端 DAG 逐步骤进度；并行分支不会逐条展示，活动步骤百分比使用当前阶段总体进度。需要在后端增加 steps 协议才能达到 Qomicex 的精确度。
- 整合包在线安装仍走后端既有的“下载整合包文件 → 导入实例”多阶段任务 id；自动发现的任务元数据由事件消息推断分组，没有前端重试描述符（失败后需重新发起），且过程可能在后端切换任务 id 后出现连续卡片。该项需要后续后端任务身份统一后才能真正对齐。
- 参考项目在下载进程中的 CurseForge 受限文件补全（BlockedModsDialog）、渲染器/Java 下载卡、资源批次卡等能力未在本次移植范围内；本项目既有资源安装弹窗与整合包安装行为未变。
- 前端任务库、组件与样式新增/重写约 2200 行（含 CSS），但无新增自动化测试框架；本次用无头浏览器与 mock IPC 做交互验证，真实桌面窗口与真实下载仍需人工或后续端到端测试。

## 备选方案

- 把 `DownloadCenter.tsx` 与 Tailwind/morphicons 直接引入本项目：依赖、主题与组件体系冲突，且会绕过既有后端事件/命令封装，不采用。
- 继续修补旧任务面板（增加 ref 持久化与局部重试）：改动小但无法解决元数据易丢、步骤虚假和版本流程与参考差异，不采用。
- 同时重写 Rust 下载队列为可持久化任务存储并新增步骤协议：能补齐后端差距，但范围远超“加入下载流程与页面布局”，且会触碰已真实验证的暂停/续传/取消状态机，本轮不采用，作为已知边界记录。

## 验证方式

2026-12-23，工作目录 `D:\Project\turf-launcher-web`：

- `npm run lint`：0 warnings、0 errors（57 文件）。
- `npm run build`：`tsc -b` 与 `vite build` 通过，无 TypeScript 错误。
- 无头 Edge + CDP（临时目录 `C:\Users\24658\AppData\Local\Temp\turf-tools`，不在仓库内）在 1440×900 视口注入 mock `__TAURI_INTERNALS__` 与演示任务/真实结构版本清单，验证页面渲染和交互；这些是浏览器 mock 验证，不是真实 Tauri 后端下载：
  - 任务中心空态、7 个演示任务：初始 7 张卡片；筛选“下载中”3 个（26.3 Fabric、Fabulously Optimized、Just Enough Items）、“已暂停”1 个（All the Mods 10）、“失败”1 个（Forge 47.4.0 生存服）、“已完成”2 个；点击“游戏”分组后 `turf:download-groups-collapsed` 为 `["game"]` 且 1 个分组内容 `hidden=true`。
  - 操作联动：26.3 任务暂停 → 徽章“已暂停”，继续 → “下载中”；取消 JEI 任务 → 卡片移除、任务数 7→6；重试 Forge 失败任务 → 徽章“下载中”、错误框清除、重试按钮消失；清除已完成/失败 → 剩 4 个进行中/暂停任务，`localStorage` 持久记录状态一致。
  - 原版流程：任务页点“下载版本” → 选 1.21.10 → 配置页默认实例名 `1.21.10` → 开始下载 → 调用 `start_download`，返回任务中心，8 个任务，新卡片“下载中”，持久化记录含 `group=game`、`retry.kind=game`。
  - 加载器流程：选 1.21.10 → 配置页加载器选 Fabric → 读取 `0.16.10`（推荐）并自动改实例名 `1.21.10-fabric-0.16.10` → 开始 → 调用 `start_install_loader`，任务中心新卡片元数据 `Fabric 0.16.10`、4 步步骤列表、持久化 `retry.kind=loader`。
  - 视觉截图（临时目录）：任务中心（空态与 7 任务多种状态）、下载新版本筛选/网格页、配置安装页（原版与 Fabric）均实际渲染并人工检查。
  - 版本分类：同一 mock 清单中 4 月 1 日发布的正式版 26.1.1 修正后显示“正式版”；已知愚人节 id 与 4 月 1 日快照归入愚人节版，非 4 月 1 日快照归入“快照”。资源页从任务中心点击“社区资源”后仍正常渲染左侧导航、搜索卡片与 Modrinth 结果列表。

未验证：

- 未从真实 Tauri 桌面窗口点击验证，也未通过新页面发起真实网络下载或真实启动；验证使用 mock IPC。
- 未对真实后端整合包安装的自动补卡/多 taskId 流程做界面验证；该路径为已知残余风险。
- 未做窄窗口下的逐断点视觉验收、未测试深色主题与高缩放显示。
