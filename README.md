# SecAgent · Computer Use 插件

让 SecAgent 像真人一样操控 Windows：**环境自检、元素侦察、按编号点击、截屏、移动、拖拽、滚动、输入文本、组合键**，并内置**设置控制台**与**浏览器扩展桥**。

- **v0.2 起**加入“元素地图”：系统列出可交互元素并编号，模型只选编号，坐标由系统给出，不再裸猜像素；
- **v0.3 起**加入**设置控制台**：各种参数可调、**OmniParser 一键安装并启动**、**卡思考时温和提醒**；
- **v0.4 起**加入 **doctor 自检**：安装后先运行，一次验证系统库 / 屏幕探针 / UIA / Python / OmniParser，失败项直接给修复建议；并支持 **HuggingFace 镜像与 pip 镜像**，国内一键安装不再卡死；
- **v0.5 起**统一**坐标契约**（截图长边缩放 + 多显示器归一，所有 x,y 都是截图内相对坐标）、新增 **wait / cursor_position / windows / focus / launch / clipboard** 原语、**inspect(scope=desktop)** 可侦察任务栏与桌面；
- **v0.7 起**加入**浏览器扩展桥**：配对「SecAgent 浏览器桥」扩展（Chrome/Edge，本仓库 `extension/`）后，网页任务可 `inspect(backend="extension")` 直读 DOM——毫秒级、真实元素结构；另有 `tabs`（列/切标签页）与 `read_page`（读页面文本）工具；auto 模式在 UIA 稀疏时自动回退扩展（先于 OmniParser）。安装配对见 [docs/EXTENSION.md](docs/EXTENSION.md)；
- **v0.7.1 起**：**type 中文乱码根因修复**（keybd_event 8 位 bScan 截断 → SendInput 16 位 wScan）；**点击落点红圈标记**（Agent 操作肉眼可循迹，设置可关）；**launch 直接吃应用名**（桌面/开始菜单快捷方式自动索引回退，spawn 挂死 15s 超时兜底）+ 新工具 `apps` 搜索已安装应用；**扩展零输入配对**（固定端口自动发现 + 控制台一键允许，小白三步完成）。
- **v0.7.2**：修 **点击标记实机不可见**——0.7.1 直接画屏幕 DC 的内容不进 DWM 合成（桌面永远看不到）；改为**分层窗口**（UpdateLayeredWindow + 预乘 alpha 位图，红环 + 亮心 300ms），独立于窗口重绘管线。
- **v0.7.3**：分层窗口实机**仍不可见**（缺 Windows 侧观测手段）——发光反馈归位宿主：新增 `api.flashMarker`（宿主透明窗 + **跑马灯 AI 光效**），插件双通道调用（宿主优先、koffi 兜底+全程诊断）。**全操作发光**：点击/移动/拖拽=跑马灯光环（红）、**输入=输入区域胶囊**（蓝色 caret 闪烁）、**组合键=键帽浮标显示按的什么**（如 Ctrl+C）、滚动=方向箭头轻提示、聚焦=窗口中心琥珀环。doctor 新增发光通道自检（报告 host/native/off）。所有动画点击穿透，绝不影响鼠标操作。

- 格式：SecAgent 自有插件（`secagent-plugin.json` + `main.mjs`）
- 系统：动作仅 Windows（依赖 user32/gdi32 + PowerShell）；设置控制台在任意平台可打开
- 运行时依赖：[koffi](https://koffi.dev/)（FFI，随发布包打包，无需用户安装）
- 模型要求：主模型必须是**VLM**（如 GPT-6A、Qwen-3.8Flash、GLM-5.3Flash、Gemini-4A、豆包-2.1Pro、Claude-Opus5.5）

## 提供的工具

| 工具 | 作用 |
|---|---|
| `computer-use__doctor` | **安装后先运行**：环境自检，逐项验证并给出修复建议 |
| `computer-use__settings` | 在系统浏览器打开**设置控制台** |
| `computer-use__screenshot` | 截取整个屏幕（含多显示器），返回图片 + 坐标契约说明 |
| `computer-use__wait` | 等待界面响应（50-10000ms），动作之间避免“点了没反应” |
| `computer-use__cursor_position` | 读取指针位置，核对上一次点击是否落在预期位置 |
| `computer-use__inspect` | 侦察可交互元素，返回编号清单；`annotate=true` 返回带编号框的标注图；`scope=desktop` 覆盖任务栏/桌面；`backend="extension"` 走浏览器 DOM 直读（需配对扩展） |
| `computer-use__tabs` | 浏览器标签页列表 / 切换（需配对扩展） |
| `computer-use__read_page` | 读浏览器当前标签页可见文本（需配对扩展） |
| `computer-use__windows` | 列出可见顶层窗口（标题 + 进程号） |
| `computer-use__focus` | 按标题正则把焦点切到目标窗口 |
| `computer-use__apps` | 按名称搜索本机已安装应用（桌面/开始菜单快捷方式索引） |
| `computer-use__launch` | 启动应用——**直接写应用名即可**（如 launch("腾讯视频")），失败自动回退快捷方式；也可启动可执行文件/打开网址 |
| `computer-use__clipboard` | 剪贴板读写（**默认关闭**，需在设置中显式开启） |
| `computer-use__click` | **按 elementId 点击**（坐标系统给）；也支持 x,y 兜底、双击/右键/中键 |
| `computer-use__move` | 移动指针 |
| `computer-use__drag` | 从一点拖拽到另一点 |
| `computer-use__scroll` | 垂直滚动（amount 缺省用设置默认值） |
| `computer-use__type` | 输入文本（支持中文） |
| `computer-use__key` | 组合键，如 `ctrl+c`、`alt+tab`、`f5` |

## 坐标契约（v0.5 起，重要）

模型与系统之间**只有一套坐标系**，避免过去“inspect 给绝对坐标、click 收相对坐标”导致的多显示器点飞：

- 所有工具的 `x,y` 一律是**相对本次截图左上角**的像素，单位与模型看到的那张图一致；
- 截图按“长边 ≤ `maxSidePixels`（默认 1568，与 Claude computer-use 一致）”缩放，多显示器虚拟原点（可能为负）也一并归一；
- `screenshot` 会在图片后附一行文本，写明截图尺寸 / 物理分辨率 / `scale` / 虚拟原点；`inspect` 输出的 `bbox` 用同一套坐标；
- 系统在执行动作前自动 `display ÷ scale + origin` 换算回物理像素；`elementId` 点击直接走元素物理中心，不受缩放影响。
- **怎么选这个值**：默认 1568 对应 Claude computer-use 的坐标空间。若主模型是坐标接地模型（UI-TARS、OSWorld 系 grounding 模型），把它设成该模型输出的坐标分辨率（如 1920×1080）——这是 Agent-S 用 `--grounding_width/height` 显式对齐的同一件事，落点最稳。

## 安装

1. SecAgent → 设置 → 插件 → **从 ZIP 安装**，选择发布包 `computer-use-<version>.zip`；
2. 启用插件，确认主模型为视觉模型；
3. **先跑一次自检**：对 Agent 说“运行 doctor 自检”，全部通过（✅）再开始干活；失败项会给出修复建议；
4. 直接对话，例如：
   - “截屏看看我桌面上有什么”
   - “打开记事本，输入‘你好世界’，然后保存到桌面”
   - “把浏览器里这个表单填一下”（已配对扩展时 Agent 会自动走 DOM 直读，又快又准）
   - “打开设置，把元素上限调到 40”

## 国内用户：镜像加速（v0.5.7+）

OmniParser 一键安装要下载约 1.1 GB 权重 + torch 等依赖。**权重默认从魔搭（modelscope.cn，阿里云托管）直连下载，国内一般无需任何配置**；pip 依赖建议配置镜像源：

| 设置项 | 填写示例 | 说明 |
|---|---|---|
| pip 镜像源 | `https://pypi.tuna.tsinghua.edu.cn/simple` | 强烈建议填写 |
| HuggingFace 镜像 | `https://hf-mirror.com` | 可选。权重下载的**兜底源**（魔搭失败后再试）；部分网络 hf-mirror.com 不可达，留空即可 |

权重逐文件下载、支持断点续传（中断后重试不重复下载）；失败自动按「魔搭 → 设置的镜像 → HuggingFace 官方」换源重试。pip 安装自动加 `-i` 参数。

## 设置控制台

对 Agent 说“打开设置”，或调用 `computer-use__settings`，会在**系统浏览器**打开本地控制台（仅 `127.0.0.1`，带一次性 token 与 Host 校验）。

可调参数（分组）：

| 分组 | 参数 |
|---|---|
| 感知 | 感知后端（auto/uia/omniparser）、元素数量上限、是否只列可交互元素、UIA 超时、自动回退阈值、**截图长边上限**、**UIA 侦察范围（前台窗口 / 整个桌面）** |
| OmniParser | 启用兜底、服务地址、开机自启、**一键安装/启动/停止/卸载** |
| 思考提醒 | 启用、思考时间预算（秒）、单任务最大动作轮次、卡住后处理、提醒文案 |
| 动作 | 点击前先 inspect、动作后截图验证、默认滚动格数 |
| 安全 | 高风险动作先确认、**允许剪贴板读写（默认关闭）** |

> 标注“立即生效”的参数由后端真正读取；标注“行为引导”的参数通过提示词 / Skill 引导模型（纯插件无法在引擎层强制）。

## OmniParser：一键安装（推荐）

UIA 覆盖不到自绘 UI、游戏、Canvas 时使用。控制台 → “本地视觉服务” → **一键安装并启动**，插件会自动：

1. 检测 Python（3.10~3.12，只接受有 OmniParser 依赖预编译包的版本；缺省时提示 `winget install Python.Python.3.11`）；
2. 在用户目录建立虚拟环境（`~/.secagent/computer-use/omniparser`）；
3. 下载 OmniParser 源码、安装依赖（torch/transformers/ultralytics 等）；
4. 下载模型权重（`microsoft/OmniParser-v2.0` + Florence-2 tokenizer，约 1.1 GB；默认魔搭直连，失败依次尝试镜像/官方源，断点续传）；
5. 写入并后台拉起 `/parse` 服务，健康检查通过后开关生效。

安装耗时取决于网络，控制台会显示阶段与进度；可勾选“开机自启”。卸载会删除虚拟环境与权重。

### 手动部署（可选）

也可指向你自己部署的服务：在控制台填写“OmniParser 服务地址”。服务需接受 `POST /parse`（multipart 图片或表单字段 `base64`），返回：

```json
{ "parsed_content_list": [ { "type": "icon", "bbox": [x1,y1,x2,y2], "interactivity": true, "content": "..." } ],
  "image_size": { "width": 1920, "height": 1080 } }
```

> UIA 已知盲区：自绘界面、游戏、远程桌面内、管理员窗口（UIPI 隔离，需提权或虚拟机）。

## 思考提醒（卡思考 / 左右脑互博）

- **任务开始**：提示词注入“思考时间预算 + 最大动作轮次”，引导模型控制思考；
- **循环内**：动作轮次达到上限、或两次动作间隔过长（疑似卡思考）时，在工具结果中**温和提醒**尽快收敛；
- 收到提醒后应立即给出下一步或结论；确实无法继续就向用户说明卡点；
- “自动降低思考力度 / 自动切换模型 / 思考中硬中断”属**宿主核心层**能力（`ModelToolAgent` 主循环），当前插件仅做温和提醒，需后续在 SecAgent 核心实现。

## 工作原理（简述）

标准循环：**截图 → 元素侦察 → 模型选编号 → 系统坐标执行 → 再截图验证**。

- 元素地图（Set-of-Mark）：`inspect` 先把可交互元素框出并编号，模型只回答“点 #几”，点击坐标取该元素中心（系统给）；
- 截图：优先走 **原生 sidecar**（`native/bin/secagent-capture.exe`，Rust，v0.10 起）——捕获（GDI `BitBlt` + `GetDIBits`）、盒式降采样、PNG/JPEG 编码全部在独立进程完成，像素不经过 Electron 主进程（旧链路在主进程里逐像素处理，1440p 下一张截图卡数百毫秒）。sidecar 缺失/崩溃/超时/输出不符合尺寸契约时自动回退旧 JS 链路（零依赖 PNG 编码器），`doctor` 的「原生截图 sidecar」项可见当前走哪条；
- 鼠标：`SetCursorPos` + `mouse_event`；键盘：`keybd_event`（文本 `KEYEVENTF_UNICODE`，组合键虚拟键码）；
- DPI：线程级 `PER_MONITOR_AWARE_V2` 上下文截图与操作，坐标自洽，结束恢复；
- 窗口/剪贴板：走 PowerShell（`-EncodedCommand` UTF-16LE）通道而非新增 FFI，避免无法在无 Windows 环境验证的原生字符串互操作；写入剪贴板的文本按码点转成字符数组，不做字符串拼接；
- 设置控制台：主进程起 `127.0.0.1` HTTP，随机端口 + token + Host 校验。

## 开发

```bash
npm install        # 安装 koffi（含各平台预编译二进制）
npm test           # 单元测试（注入 fake native/runner/fetch，无需 Windows）
npm run check      # 语法检查
npm run pack       # 生成 release/computer-use-<version>.zip

# 原生截图 sidecar（Rust）
npm run fetch:sidecar     # 取回 CI 产物 → native/bin/secagent-capture.exe（需 GITHUB_TOKEN）
npm run sidecar:build     # 或本机 cargo build --release（需 Rust 工具链）
# 无 GitHub 凭证时在 Linux 上交叉构建：bash scripts/xbuild-sidecar.sh <rustupHome> <cargoHome> <mingw库根> <仓库根>
# （Rust 自带 lld + Debian mingw-w64 运行库；产物未经 Windows 实机运行，doctor 可见其状态）
```

> 单元测试任意平台可跑（系统调用收敛为可注入原语；设置服务用真实本地 HTTP）。真实 Win32 行为请在 Windows 真机按下方清单自测。

## 真机自测清单（发布前）

- [ ] 从 ZIP 安装并启用，插件状态为“已就绪”；
- [ ] `settings` 能打开控制台，改参数后保存生效；
- [ ] 截屏返回清晰图片，尺寸与当前分辨率一致；
- [ ] **原生截图 sidecar**：`doctor` 报「原生截图 sidecar（Rust）v0.1.0 就绪」；截图期间界面不卡顿；观察窗有画面且与主图同帧；把「截图长边上限」改 800 后坐标仍准（契约自检）；
- [ ] **回退**：退出 SecAgent，删掉插件目录下 `native/bin/secagent-capture.exe` 再截图——仍能出图，`doctor` 报「已回退 JS 截图链路」；
- [ ] `inspect` 能列出目标软件的按钮/输入框；`annotate` 编号与界面对应；
- [ ] 按 elementId 点击，在 100% 与 150% 缩放下落点均准确；
- [ ] 输入中文与英文均正确；`ctrl+c`/`alt+tab`/`f5` 等组合键生效；
- [ ] 滚动、拖拽正常；多显示器（如有）坐标正确；
- [ ] **坐标契约**：把“截图长边上限”改成 800 后重截，`click({x,y})` 仍落在截图上同一视觉位置；
- [ ] **inspect(scope=desktop)** 能列出任务栏/桌面图标；
- [ ] `windows` + `focus` 能切到目标窗口；`launch('notepad')` 能启动；
- [ ] （可选）控制台一键安装 OmniParser 成功并运行，自绘界面回退生效；停用/卸载无残留。

## 如何发布

推荐通过 **GitHub Releases** 分发（SecAgent 支持 zip 直装）：

1. **更新版本号**：同步 `secagent-plugin.json` 与 `package.json` 的 `version`；记录变更；
2. **打包**：
   ```bash
   npm install
   npm test && npm run check
   npm run fetch:sidecar  # 取回 CI 构建的 native/bin/secagent-capture.exe（缺失则本次包不含 sidecar，运行时回退 JS 链路）
   npm run pack          # 产出 release/computer-use-<version>.zip
   ```
3. **校验和**：`sha256sum release/computer-use-<version>.zip`
4. **提交、打 tag、发布**：
   ```bash
   git add -A && git commit -m "release: computer-use plugin v<version>"
   git tag computer-use-v<version>
   git push origin main --tags
   ```
   GitHub → Releases → 选该 tag → 上传 zip，粘贴 SHA-256 与变更 → Publish。

## 安全说明

- 该插件能操控整个桌面并键入任意内容，能力较大。建议配合敏感操作确认，初次体验可在虚拟机或测试账户中进行。
- 剪贴板能力**默认关闭**；开启后模型可读取剪贴板（可能含密码/验证码/令牌），请在可控环境再开。
- 宿主工具守卫会对高风险键入文本与组合键（如 `alt+f4`、`ctrl+alt+delete`）做确认拦截，这是真正的闸门；插件设置里的“高风险先确认”是提示词层面的补充。
- 设置控制台仅监听 `127.0.0.1`，带 token 与 Host 校验；请勿安装来源不明的插件包，安装前核对 SHA-256。
- 未来若需进程级隔离，可把执行器改写为独立 stdio MCP 进程（SecAgent 支持插件携带 stdio MCP）。

## 故障排查

- **缺少 koffi**：发布包未含 `node_modules/koffi`，重新 `npm install` 后 `npm run pack`。
- **一键安装失败**：确认已装 Python 3.10~3.12（3.13+ 无 numpy==1.26.4 预编译包会编译失败）且网络可访问 GitHub/HuggingFace；可重试，已完成的步骤会跳过。
- **依赖下载中断（RemoteDisconnected）**：直接重试——已下载的包从本地缓存续传，不会重复下载；频繁断连就换一个 pip 镜像源。
- **WinError 32（文件被占用）**：杀毒软件正在扫描刚下载的包，把 ~/.secagent/computer-use 加入杀毒白名单或暂时关闭实时防护后重试。
- **权重下载失败/hf-mirror.com 不可达**：权重默认走魔搭（modelscope.cn）直连，无需镜像；可直接重试，已完成的文件自动跳过、断点文件自动续传。
- **服务未在超时内就绪（TokenizersBackend has no attribute additional_special_tokens）**：transformers 版本过新（4.53+ 的 tokenizer 后端与 Florence-2 remote code 不兼容）——升级插件到 0.5.8+ 后重新一键安装即可（依赖已装齐时只做版本降级，权重不会重下）。
- **服务未在超时内就绪（couldn't connect to 'https://modelscope.cn' … configuration_florence2.py）**：config.json 的 auto_map 带仓库前缀（`microsoft/Florence-2-base-ft--`），transformers 见前缀就去线上仓库拉 remote code 而不用本地文件——升级到 0.5.9+ 后重新一键安装（秒级），启动时会自动剥离前缀、完全离线加载。
- **inspect 对自绘界面（QQ音乐等）失败/元素为 0，模型只能目测坐标空转**：0.5.x 的 auto 模式下 OmniParser 超时会把 UIA 已有结果一起丢掉、整个 inspect 抛错；0.6.0 起 auto 模式自动降级保留 UIA 结果并附分诊警告。同时 `/parse` 客户端超时默认放宽到 90 秒（CPU 推理一屏几十个元素属正常慢，可在设置「OmniParser 响应超时」调整），服务端 caption 由 beams=3/max_new_tokens=256 收敛为 greedy/32（CPU 快一个数量级）。若仍超时，错误会明确区分「服务未启动」与「服务在跑但推理慢」。
- **inspect 列不出元素**：目标软件可能是自绘 UI/游戏，改用 OmniParser；管理员窗口需提权。
- **任务栏/桌面图标点不到**：默认只看前台窗口，用 `inspect(scope="desktop")`，或先 `windows` 找到窗口再 `focus`。
- **点击位置偏移**：确认截图与动作在同一 DPI 上下文（插件已自动处理）；若中途改过截图设置，请重新截图后再用坐标动作。
- **clipboard 工具报“当前关闭”**：设置控制台 → 安全 → 打开「允许剪贴板读写」。
- **模型不调用工具/看不到图**：主模型不是视觉模型，请切换为多模态模型。
