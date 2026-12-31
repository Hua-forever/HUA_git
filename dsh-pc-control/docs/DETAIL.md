> **这个插件会截取你的屏幕，并向前台窗口注入真实的键盘与鼠标事件。**
> 开始前请保存未完成的工作；任何时候都可以关掉上方的开关立即停用，
> 已经按下的键会在停用时全部释放。
> 想直接接管时：移动鼠标或连按两次 Alt，插件会立刻停止并放开所有按键。

## 一分钟理解

模型的工作循环是「先看、再动、再看」：

1. `pc_screen` 截一张图，模型亲眼看到桌面；
2. 按截图里的位置调用 `pc_click` / `pc_key` / `pc_type`；
3. 再截一张图，确认操作真的生效了。

所有坐标都是**虚拟桌面的物理像素**；截图会附带一行换算公式
（`屏幕坐标 = area 原点 + 图像坐标 ÷ scale`），`scale = 1` 时图像像素就是屏幕像素。

## 工具

**`pc_screen`** — 截取整个桌面或一个矩形，返回图像、光标位置、前台窗口和本次使用的截图后端。
参数 `x` `y` `width` `height` 都可选，四个一起给才裁剪；可选 `backend`
（`auto` / `gdi` / `dxgi`）覆盖一次调用。
默认 `auto` 会先走 **DXGI Desktop Duplication**，所以游戏和 DirectX 窗口能截到真实画面；
DXGI 不可用时自动回退 GDI，并在截图文案里写明原因（`capture: gdi (DXGI unavailable: …)`）。
它同时会解除「用户接管」状态，是接管之后重新开始的第一步。

**`pc_windows`** — 列出可见顶层窗口：句柄、标题、进程、外框与客户区、是否最小化、是否前台。
可选 `filter`（模糊匹配标题或进程名）与 `limit`（1–200，默认 30）。

**`pc_focus`** — 把窗口切到前台，最小化的先还原。
给 `hwnd`（来自 `pc_windows`）最快；也可以给 `title`，但必须只匹配一个窗口。

**`pc_click`** — 移动并点击。必填 `x` `y`；
可选 `button`（left / right / middle，默认 left）、`clicks`（1–3，默认 1）、`holdMs`（0–5000，默认 0）。

**`pc_drag`** — 按住拖动，适合滑杆、框选、拖窗口。必填 `x1` `y1` `x2` `y2`；
可选 `durationMs`（≥100，默认 400）与 `button`。

**`pc_scroll`** — 滚轮滚动。必填 `dy`（正数向下）；
可选 `dx`（正数向右）与 `x` `y`（先移动到这里再滚）。

**`pc_key`** — 按键或组合键，用扫描码发送，游戏和原始输入程序也能收到。
必填 `keys`，例如 `["ctrl+shift+s"]`、`["enter"]`；
可选 `action`（press 点按 / down 按住 / up 抬起）、`holdMs`（0–5000）、`repeat`（1–20）、
`releaseAll`（先释放插件按住的所有键）。

键名：`a`–`z`、`0`–`9`、`f1`–`f24`、`enter` `tab` `esc` `space` `backspace` `delete` `insert`
`home` `end` `pageup` `pagedown` `up` `down` `left` `right`，修饰键 `ctrl` `shift` `alt` `win`，
用 `+` 组合。

**`pc_type`** — 输入文本，支持中文。必填 `text`（≤2000 字）；
换行自动按 Enter，制表符自动按 Tab。

**`pc_find_app`** — 在本机找程序，不靠猜测安装路径。必填 `query`（名称或片段，不区分大小写）；
可选 `limit`（1–50，默认 15）。搜索三处并标注来源：

- `shortcut` — 开始菜单里的 `.lnk` 快捷方式（系统级 + 用户级）；
- `app-path` — 注册表 `App Paths` 里登记的可执行文件；
- `path` — `PATH` 目录下名称匹配的 `.exe`。

返回 `name` / `kind` / `source` / `path`，可直接交给 `pc_launch`。

**`pc_launch`** — 通过 Windows shell 启动程序、快捷方式、文档、文件夹或 URL。必填 `target`；
可选 `args`（原样参数字符串）、`cwd`、`waitForWindow`（等新窗口标题出现）与
`waitMs`（200–30000，默认 6000）。只给程序名时会先用 `pc_find_app` 解析。
返回启动耗时和等到的窗口句柄/标题；之后照常用 `pc_windows` / `pc_focus` 再输入。

`pc_launch` 只是"请求 shell 启动"，提权程序会弹 UAC 确认框——那个框只有人能点，
所以需要管理员权限的工具请改用命令行路径（例如 `schtasks /run`），不要指望点窗口。

**启动带启动器的游戏**：先启动它自己的启动器（例如米哈游启动器 `D:\Program Files\miHoYo Launcher\launcher.exe`），
在启动器里点「开始游戏」，游戏才会带着登录态进入。直接启动游戏 exe 可能白屏后自行退出——
绝区零就是这样（2026-11-21 实测：直接跑 `ZenlessZoneZero.exe` 白屏退出；经米哈游启动器则可以进入游戏）。
DSH 以管理员运行时，启动器和游戏都会继承管理员权限，点击、Esc、按住 W 走路都实测可用。

**`pc_record`** — 把真人的键盘和鼠标录成可回放的脚本。必填 `action`：
`start`（`name` 必填，开始采样）、`stop`（保存）、`cancel`（丢弃）、`status`（查看进行中的录制）。
采样间隔由配置 `recordSampleMs` 决定（默认 10 ms）；按键、修饰键、鼠标左右中键和指针移动都会记录，
**滚轮不记录**，比采样间隔还短的轻点可能漏掉。脚本存在 `$DSH_HOME/pc-control/scripts/*.json`。

**`pc_script`** — 管理并回放录制好的脚本。必填 `action`：
`list`（可给 `limit`）、`show`（`name`，返回前几条事件预览）、`run`（`name`，可给 `speed` 0.25–4）、
`delete`（`name`）。回放走和其它工具相同的注入管线，因此同样受「用户接管」保护；
回放前先 `pc_focus` 目标窗口，回放后用 `pc_screen` 确认结果。

**`pc_awake`** — 让 Windows 和显示器保持唤醒，或查询当前状态。必填 `action`：
`start`（保持唤醒，直到 `stop`、插件停用或进程退出）、`stop`（释放）、`status`（同时报告 DSH 是否以管理员身份运行）。
它不改任何系统设置，适合无人值守的远程会话——空闲休眠或息屏会把会话送进没人能解开的锁屏。
不过它只能**预防**休眠/息屏，已经锁定的桌面仍然无法操作。

**`pc_gamepad`** — 插入/操作/移除一个**虚拟 Xbox 360 手柄**（经 ViGEmBus 驱动）。这是真正意义上的"第二个输入设备"：
游戏把真键盘鼠标的合成输入过滤掉时，手柄事件仍然会被接受。必填 `action`：
`connect`（插入虚拟手柄）、`disconnect`（移除）、`status`（驱动与客户端状态）、
`press`（按 `buttons` 按住 `holdMs` 毫秒后松开）、`update`（设置持续状态）、
`read`（用 XInput 读回当前手柄状态，验证设备真的存在）。
`buttons` 用 `+` 连接，例如 `a+b`、`dpad_up`、`left_shoulder`；摇杆 `leftStickX/Y`、`rightStickX/Y` 取值 -32768–32767；
扳机 `leftTrigger`/`rightTrigger` 取值 0–255。
需要 ViGEmBus 驱动（本机已装）和 ViGEmClient.dll：插件会自动在 Program Files 下找随程序打包的副本，
也可以用配置 `gamepadClient` 或环境变量 `DSH_PC_CONTROL_VIGEM` 指定路径。插件停用时手柄会自动移除。

## 配置

- `maxImageTokens` — 单张截图的视觉 token 预算，64–1024，默认 `1024`。
  越大越清晰，每次看图也越贵；1024 是 DeepSeek 的单图上限。
- `dragStepMs` — 拖拽插值步长，4–200 毫秒，默认 `16`。越小越平滑，总耗时越长。
- `settleMs` — 移动光标后、点击前的等待，0–2000 毫秒，默认 `40`，给目标窗口反应时间。
- `clickIntervalMs` — 多击（双击/三击）之间的间隔，0–2000 毫秒，默认 `90`，
  也用作连续按键的间隙。
- `takeoverDistance` — 用户接管判定：指针离开插件放置的位置累计超过多少像素就取消控制，
  0–200，默认 `60`；`0` 关闭鼠标信号。
- `takeoverAltTaps` — 用户接管判定：连按几次 Alt 取消控制，0–3，默认 `2`
  （两次需在 0.7 秒内）；`0` 关闭键盘信号。

## 用户随时可以接管

模型不是唯一的操作者。插件在动作运行的间隙（约每 40 毫秒）观察两个信号，并且
**每移动一次光标之前都会先比对一次**——否则下一步的移动会把刚才的偏移抹掉：

- **指针被移动**：插件只把光标放到它自己算好的位置；如果指针持续偏离这个位置、
  累计超过 `takeoverDistance` 像素，就认为人在动鼠标或触控板；
- **Alt 连按两次**：想在键盘上喊停时，0.7 秒内按两下 Alt 即可（快捷键是暂定的，
  可用 `takeoverAltTaps` 调整或关闭）。

任一信号命中后，插件立刻释放所有按住的键和鼠标按钮，正在执行的动作在下一个检查点停下并
返回「control cancelled」；之后 `pc_click`、`pc_drag`、`pc_scroll`、`pc_key`、`pc_type`
都会拒绝执行，直到模型重新调用 `pc_screen` 看一眼桌面为止。也就是说：**接管之后，
模型必须重新观察，才可以继续**。插件自己按住的 Alt 不计入连按判定。

## 截图后端：DXGI 与 GDI

默认 `auto`：先用 DXGI Desktop Duplication 复制显示器输出，DirectX / 游戏画面因此是真实的；失败时回退
GDI（`BitBlt`），并在截图文本的 `capture:` 行写明原因。

- 强制方式：配置 `captureBackend`，或 `pc_screen({ backend: "gdi" })` 只覆盖这一次。
- 隔离：DXGI 跑在独立子进程里（COM vtable 调用一旦写错只会让子进程退出，不会带走 DSH 宿主），
  单次超时由 `dxgiTimeoutMs` 控制。
- 失败缓存：一次失败后 30 秒内直接走 GDI，避免每次截图都等超时；显式 `dxgi` 不受缓存影响，会如实报错。
- 支持 BGRA8 / RGBA8 两种帧格式；HDR（R10G10B10A2 等）与旋转屏、跨显示器区域会回退 GDI。
- 空白帧检测：截图几乎全白/全黑时会在文本里加一行 `image note:`，提醒先确认窗口是否真的在渲染。

排查顺序：

1. 看 `pc_screen` 文本里的 `capture:` 行，知道用了哪个后端、为什么回退；
2. `dsh-pc-control-dev/dxgi-probe.mjs --area 0,0,640,400 --save out/x.png --gdi` 直接验证后端与 GDI 的差异；
3. 游戏仍白屏时先确认它确实在渲染（最小化、加载中、受保护内容、反作弊拦截都会白屏），再怀疑截图方式。

## 工作原理

- **看**：`BitBlt` 从桌面 DC 取像素（不依赖任何第三方库或浏览器），按视觉预算缩放后编码
  PNG 作为附件返回；缩放比例由插件决定，宿主不会再二次缩放。
- **动**：`koffi` 直接调用 `SendInput`。鼠标用虚拟桌面归一化的绝对坐标，键盘用扫描码，
  文本用 `KEYEVENTF_UNICODE`，中文和 emoji 都能原样输入。
- **稳**：按下的键和按钮都记在插件状态里；点击、拖拽、输入过程中抛错会强制抬起，
  停用插件时也会全部释放，不会留下「按住某个键」的桌面。
- 灵感来自 [OneDragon](https://github.com/DoctorReid/ZenlessZoneZero-OneDragon) 操作游戏的方式，
  但把「硬编码的识别与操作链」换成了模型自己看截图做决定。

## 要求与限制

- 仅支持 **Windows 10/11 x64**；其它平台只记一条 warn，不注册工具。
- 保存的脚本目录：`$DSH_HOME/pc-control/scripts`，可用环境变量 `DSH_HOME` 改根目录；
  脚本是纯 JSON，可以直接查看和手改。
- 录制按 `recordSampleMs`（2–100 毫秒，默认 10）采样系统输入状态，不装钩子：
  因此**滚轮不会记录**，比采样间隔还短的按键可能漏掉；录制期间别的程序（包括本插件）注入的输入
  也会被当成真人输入录进去。
- 回放速度 0.25–4 倍，单个脚本最长 10 分钟；回放中途用户接管会立刻停止并释放所有按键。
- 回放打出来的是**扫描码**，会先经过系统输入法：中文输入法处于拼音状态时，录进去的字母会变成
  候选拼音而不是直接上屏。回放前先按 `shift` 切到英文，或在脚本开头录一次切换动作；
  需要逐字保真（中文、emoji）时用 `pc_type` 而不是录制的字母键。
- 依赖 DSH 自带的 `koffi`（`resources/app.asar.unpacked/dsh/node_modules/koffi`），
  可用环境变量 `DSH_PC_CONTROL_KOFFI` 覆盖入口路径。
- 锁屏和 UAC 安全桌面是独立桌面，任何用户态注入都到不了那里（系统限制）。
- **管理员权限窗口**（`mmc.exe`、任务计划程序等）只有在 DSH 本身以管理员身份运行时才能操控；
  普通权限进程的 `SendInput` 会被 UIPI 丢弃，此时工具会报 “the pointer could not be moved … runs elevated (UIPI)”。
  以管理员身份启动 DSH 之后，提权窗口的点击、按键和截图都正常（已在 Windows 11 上实测 `cmd.exe` 提权窗口）。
- 使用原始输入（Raw Input）的游戏可能忽略绝对坐标移动与 Unicode 文本，
  这种情况请用 `pc_key` 的扫描码按键，并用 `pc_screen` 观察画面。
- 硬件加速/覆盖层画面：默认的 DXGI 后端能截到 DirectX 画面；如果它被系统拒绝（RDP 会话、受保护内容、
  显示模式切换），会自动回退 GDI，并在 `capture:` 行说明原因。
- DXGI 一次只能复制一个输出，所以**跨多个显示器的区域**、**旋转屏**会回退 GDI；硬件光标不在 DXGI 帧里，
  但截图文案始终给出光标坐标。
- 截图和输入都会占用真实桌面，请在开始前保存未完成的工作，并保留随时介入的余量。
