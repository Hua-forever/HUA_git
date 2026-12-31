# dsh-pc-control

DSH 宿主插件：让模型用真实键盘/鼠标操作 Windows 桌面，并用截图观察结果。

- 插件页标题：电脑键鼠操控 / Computer Control
- 工具：`pc_screen` `pc_windows` `pc_focus` `pc_click` `pc_drag` `pc_scroll` `pc_key` `pc_type`
  `pc_find_app` `pc_launch` `pc_record` `pc_script` `pc_awake` `pc_gamepad`
- 录制回放：`pc_record` 把真人的键鼠录成 JSON 脚本（存在 `$DSH_HOME/pc-control/scripts`），
  `pc_script` 列出 / 预览 / 回放 / 删除；回放走同一条注入管线，同样受“用户接管”保护
- 无人值守：`pc_awake` 可临时阻止休眠与息屏（不改系统设置），`status` 同时报告 DSH 是否提权——
  只有提权的 DSH 才能操控管理员权限窗口
- 第二输入设备：`pc_gamepad` 经已签名的 ViGEmBus 驱动插入一个虚拟 Xbox 360 手柄，
  供不认合成键鼠的游戏使用；用 `read` 通过 XInput 读回，可自证设备真实存在
- 截图后端：`pc_screen` 默认先走 **DXGI Desktop Duplication**（游戏 / DirectX 窗口能截到真实画面），
  失败自动回退 GDI 并在文本 `capture:` 行说明原因；`captureBackend` 或单次 `backend` 参数可强制
- 用户接管：移动鼠标（累计 ≥60 px）或连按两次 Alt 立即取消控制、释放所有按键；
  模型需重新 `pc_screen` 才能继续
- 依赖：零 npm 依赖；运行时动态加载 DSH 自带的 `koffi` 调 Win32 API，DXGI 捕获在独立子进程里跑

## 安装

```text
plugin_manager action: install_bundle target: "D:\\Users\\HUA\\Documents\\deepseek-harness\\default-workspace\\dsh-pc-control"
```

目录安装会把工作区目录 link 进 profile；要从一份独立副本运行，先 `pnpm pack`，再把生成的
`local-dsh-pc-control-<version>.tgz` 作为 target 安装。替换已安装的包后需要重启 DSH，
新的 JavaScript 模块才会生效。

安装后确认行存在：

```text
cordis_inspect_query { platform: "host", provider: "Config", method: "listConfigs", input: { name: "@local/dsh-pc-control" } }
```

替换代码后需要重启 DSH 才会加载新的 JS 模块世代。

## 结构

```
index.js            工具注册、配置、输入释放钩子
lib/win32.js        koffi 绑定：窗口/进程/光标/焦点/截图/发送输入
lib/screen.js       截图 → 缩放 → PNG → 附件；后端选择与 capture 元数据
lib/backend.js      截图后端决策表（auto / gdi / dxgi，跨屏与失败回退）
lib/dxgi.js         DXGI 子进程的父侧：超时、协议解析、失败缓存
lib/dxgi-child.mjs  DXGI Desktop Duplication 实现（COM vtable，隔离在子进程）
lib/apps.js         本机程序搜索（开始菜单 / App Paths / PATH）与 shell 启动
lib/fit.js          DeepSeek 视觉 token 预算换算（≤1024 token）
lib/png.js          最小 PNG 编码器（zlib + CRC32）
lib/input.js        鼠标/键盘事件、按住状态、串行化与 releaseAll
lib/record.js       键鼠录制（轮询采样）与脚本存储、回放
lib/gamepad.js      虚拟 Xbox 360 手柄（ViGEmClient 绑定、按钮解析、XInput 读回）
lib/takeover.js     用户接管判定：指针漂移累计 + Alt 连按窗口（纯状态机，可单测）
lib/windows.js      窗口枚举与格式化
```

`dev/selfcheck.mjs` 是不依赖宿主的离线自检：几何、PNG、窗口枚举、
光标绝对定位、用户接管状态机、配置/工具面、后端决策表、DXGI 子进程协议（成功/失败/崩溃/超时）、
DXGI 与 GDI 同区域比对、以及一次记事本端到端闭环。运行：

```bash
ELECTRON_RUN_AS_NODE=1 "C:/Users/HUA/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe" \
  dev/selfcheck.mjs
```

单独验证 DXGI 后端（会把一张 PNG 落到 `out/` 供肉眼比对）：

```bash
ELECTRON_RUN_AS_NODE=1 "C:/Users/HUA/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe" \
  dev/dxgi-probe.mjs --area 0,0,640,400 --save out/dxgi.png --gdi
```

## 已知限制

- 插件页目前只有说明文档，没有配置表单入口：八个配置项由宿主校验并生效（默认值即可用），
  但要在界面上修改，需要再为该 bundle 提供一个客户端 slot 贡献（尚未实现）。
- DXGI 一次只复制一个输出：跨多个显示器的区域、旋转屏会回退 GDI；HDR 帧格式也会回退。
- DXGI 子进程首次截图为空帧时会重试，整次捕获约 250–450 ms；GDI 约 30–60 ms。
- `pc_scroll` 的 `dy` 正方向表示"向下滚动"，与 Windows 原始滚轮 delta 符号相反，已在代码内换算。
- 接管检测每 40 ms 采样一次；`takeoverDistance` 太小会把指针抖动当成接管，
  太大则人要移动更远才生效。
