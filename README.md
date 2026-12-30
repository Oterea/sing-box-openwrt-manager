# sing-box OpenWrt Manager

**2.0.0-r1 开发版**，面向 OpenWrt 25.12 全新安装。此分支不提供 1.x 数据迁移。公开软件源跟随正式发布版本，测试分支请使用 Actions 构建产物。

服务包 `sing-box-openwrt-manager` 使用 Go，按需执行配置校验、下载、调度、健康检查、切换、回滚和诊断。OpenWrt 通过 procd 托管系统的 `/usr/bin/sing-box` 和分钟定时脚本。Go 管理器执行完就退出。Shell 保留服务入口、定时触发和 procd 适配，ucode 负责 UCI 与 LuCI RPC。界面包 `luci-app-sing-box-openwrt-manager` 为通用的 `noarch` 包。

三个 aarch64 包使用相同的 ARM64 指令基线，按 OpenWrt 包架构分别打包。

## 选择安装包

运行 `grep DISTRIB_ARCH /etc/openwrt_release`，按结果选择同名目录。当前构建以下五种服务包。

- `x86_64`
- `aarch64_cortex-a53`
- `aarch64_generic`
- `aarch64_cortex-a72`
- `arm_cortex-a7_neon-vfpv4`

[分支构建](https://github.com/Oterea/sing-box-openwrt-manager/actions/workflows/packages.yml?query=branch%3Ago-v2) 的 Artifacts 中包含按架构分类的两个未签名 APK 和 SHA256 清单。仅限自行核对来源的隔离测试环境。CI 使用一次性密钥另外签名验证安装，测试密钥不会发布。

正式版通过 [GitHub Releases](https://github.com/Oterea/sing-box-openwrt-manager/releases) 分发每个架构的签名压缩包。2.0 正式发布后可下载并检查 [安装脚本](https://oterea.github.io/sing-box-openwrt-manager/install.sh) 再执行。脚本会根据架构选择 `openwrt-25.12/<DISTRIB_ARCH>/packages.adb`，核对公钥并安装两个包。运行安装脚本前需用 APK 安装兼容的 sing-box 核心。

## 使用边界

- 只接收完整 JSON。可直接使用 Sub-Store 输出的配置，不执行格式化、混入、字段替换或节点合并。TUN、eBPF、DNS、路由和面板均由原始 JSON 与核心决定。
- 管理器不生成防火墙规则，不修改 dnsmasq、网络接口、系统 crontab 或 Momo 文件。sing-box 自身仍会按配置接管网络。使用 eBPF 前需自行准备兼容核心和系统环境。
- 默认关闭开机启动，初始未选配置。检测到其他 sing-box 进程时拒绝首次接管。只停止 sing-box manager 自己的 procd 实例。不会自动迁移 Momo 的缓存、规则文件或面板目录。
- 核心以系统服务权限运行，只引入可信来源的完整配置。建议使用 HTTPS。订阅 URL 存在 UCI 中，只向可信管理员授予此 LuCI 应用的权限。导出配置、日志和系统备份可能包含凭据。

## 从配置到运行

1. 在「配置管理」新建、上传本地 JSON，或添加具名订阅并保存。可先手动更新订阅填充缓存。订阅显示名支持 1 到 64 个字符，可使用中文、空格、短横线及括号等，不能重复或包含尖括号、控制字符。编辑名称会保留内部标识、缓存和当前选择。
2. 在「运行状态 → 选用配置」选择本地文件或订阅，点击「保存选择」。保存或清空选择不会立即切换服务。「运行配置」显示当前核心实际使用的配置。
3. 在「运行状态」点击「检查配置」。检查操作不会切换服务。启动前应确认只有一个管理器负责 sing-box。
4. 启动后核对运行配置、PID、CPU、RSS 和面板入口。面板使用当前 LuCI 主机名和配置中的 API 端口，要求浏览器可达。Clash API 仅显示监听地址。
5. 服务运行时，切换选择并保存或编辑源文件后，点击「应用变更」。内容相同则跳过，有变化时先校验再重启或快速重载，现有连接可能中断。「重启」会强制重新启动，用于资源参数变更。
6. 「插件设置」可设开机延迟、每日重启、日志阈值和 Go 参数。GOMEMLIMIT 是软限制，留空沿用默认值。开机启动还要求 OpenWrt 的 sing-box-openwrt-manager 服务已启用。

## 订阅用量与诊断

订阅更新成功时，从最终响应的 `Subscription-Userinfo` 头读取用量，只显示服务商提供的数据。未返回有效用量时保留同一来源上次的记录和时间，重启设备后记录清空。不会额外请求机场地址，也不会拆分聚合订阅。

### 导出诊断包

在「运行状态」点击「导出诊断包」下载 `.tar.gz` 文件。该操作需要 sing-box manager 的管理权限。导出过程在路由器本地完成，直接在内存中打包。

| 文件 | 内容 |
|---|---|
| `system.json` | 系统、内核、CPU 架构、管理包与 sing-box 版本、内存概况 |
| `service.json` | 运行状态、资源限制、配置类型、订阅更新状态汇总 |
| `events.json` | 每个日志最近 64 KiB 中错误、超时、DNS 502/429、Smart 超时和回滚的匹配行数 |

DNS 统计匹配 HTTP 状态描述，忽略单独的请求编号。Smart 超时包括 `context deadline exceeded`。事件按匹配行数统计，适合初筛，不能用于确定错误原因或累计故障次数。包内不包含原始日志、JSON 配置、订阅地址、机场名称、流量数值或密钥。分享前仍建议核对系统信息。

## 操作与设置

- 本地 JSON 上传上限为 8 MiB。配置和完整日志通过 48 KiB 分块传输。上传使用临时空间，收齐并检查 JSON 后才替换目标文件。
- LuCI 禁止删除当前选中或运行中的订阅。请先切换配置并应用，再删除旧订阅。直接编辑 UCI 不经过此保护。
- 定时器按分钟独立触发。不同分钟的任务允许并行，同名订阅仍受文件锁保护。后台任务初始化失败会返回错误，未能启动的任务约 15 秒后提示失败。
- 只更改资源参数后，点击「应用变更」会提示重启。重新打开进程资源限制页可查看当前进程实际软硬限制，nofile 上限取自系统 nr_open。

### 快速重载

在「插件设置 → 常规设置」开启「快速重载」，默认关闭。配置变更时，「应用变更」及订阅自动应用会尝试向运行中的核心发送 `SIGHUP`。支持该信号的核心可在同一进程内重建实例，现有连接可能中断。显式重启、定时重启及 JSON 与资源参数同时变化时采用完整重启。

启动和重载时从 25 毫秒间隔开始探测，核对进程身份、入站状态和内核套接字归属。冷启动能检测到 TCP、TUN 或 eBPF，或快速重载能确认新 TCP 监听套接字时，要求连续探测稳定至少 300 毫秒。只有 PID 可查，或快速重载不能区分新旧设备时，仍至少观察 4 秒。就绪检查限时 13 秒。进程异常、检查失败或缓存提交失败会尝试恢复旧配置及资源参数。调整 Go 环境变量或进程限制后请手动重启。

### 定时任务

「插件设置 → 定时任务」可分别启用定时重启和定时清理日志。选择每天、每周或自定义 Cron，按路由器本地时间执行。关闭任务并保存会清除对应计划。清理日志保留最近一次配置检查失败记录，日志大小上限继续单独生效。订阅更新计划在「配置管理」中单独设置。

| 表达式 | 执行时间 |
|---|---|
| `0 */6 * * *` | 每天 0、6、12、18 点 |
| `30 4 * * 1-5` | 周一至周五 04:30 |
| `0 3 * * 0` | 周日 03:00 |

使用本地时间与五段数字格式，支持星号、逗号列表、数字范围和斜杠步长。星期日可写 0 或 7。月中日期与星期都指定具体范围时满足其一即可。只解析时间，不执行附加命令。继续使用 sing-box manager 内部时钟，不写入系统 crontab。

### 进程资源限制

「插件设置 → 资源限制」集中设置 Go 内存软限制和 CPU 并行度，修改后须保存并应用，再重启核心。进程资源限制区显示运行中核心的当前软、硬限制，未运行时显示「—」。可设置文件描述符数（nofile）、进程数（nproc）、虚拟地址空间（as）、数据段（data）及栈（stack）的软硬限制。通过 procd 仅传给核心实例。全部留空时继承系统值。只填软限制时保留继承的硬限制。设置硬限制时需要填写软限制，硬限制不能更低。

内存类单位为 KiB。除 nofile 外可填 `unlimited`。Linux 对 root 的进程数限制有例外，实际生效值受内核和权限影响。地址空间上限不等于常驻内存，设置过低可能阻止 Go 核心启动。

## 更新与恢复

- 远程请求支持 User-Agent、超时和重试。单份下载上限 8 MiB。默认优先使用有效缓存。启动时如已有缓存并请求远程，单次请求最多 10 秒且不重试，失败后再验证缓存。
- 默认要求至少一个入站。「插件设置」还可选择强制透明代理入站或兼容无入站配置。所有模式都执行结构检查和 `sing-box check`。本地编辑保存只验证 JSON 对象，启用时执行完整检查。
- 缓存按订阅名和 URL、User-Agent 的 SHA-256 摘要区分。成功写入新缓存后才清理同名旧缓存。删除订阅不会自动删除磁盘文件。
- 同名订阅使用独立文件锁。并发请求最多等待同名锁 10 秒，可复用先完成的有效更新。超时后启动、重启、应用变更和检查可以使用校验通过的同源缓存。不同订阅能并行下载，服务切换串行执行。所有任务合计最多同时下载两个订阅，核心检查和服务切换各自串行执行。停止请求使已在下载中的旧启动请求失效。
- 校验通过后先备份，确认旧核心停止才替换运行文件。启动失败会尝试恢复原配置并重启先前运行的服务。恢复失败时查看应用日志和备份。恢复不会修改用户源文件或 UCI 选择。未开启自动应用时刷新只校验缓存，不启动核心。
- 启动检查持续核对 PID。TUN 检查进程持有的设备和接口 UP 标志，eBPF 检查进程的 BPF 程序描述符和显式指定的共享接口，mixed、HTTP 和 SOCKS 检查指定 TCP 端口归属。其他入站仅检查进程。检查依赖 Linux procfs 和 sysfs，不证明 BPF 挂载点、DNS、远程节点或实际转发正常。
- 「配置管理」展示每个订阅最近一次尝试、成功更新时间和失败原因。LuCI 按任务标识轮询结果，超时后可查看应用日志。状态及任务结果放在内存中，重启设备会清空。定时任务仅在服务运行时按本地时间检查，错过不补跑。
- 「运行日志」仅轮询当前页签最后 16 KiB，可暂停、筛选、清空或下载。运行时每分钟检查日志并清空超阈值文件，默认 512 KiB，不是硬性容量上限。核心日志只包含标准输出和标准错误，单独指定的日志文件由核心管理。

| 路径 | 用途 |
| --- | --- |
| `/etc/config/sing-box-openwrt-manager` | 管理器设置及订阅信息 |
| `/etc/sing-box-openwrt-manager/profiles/` | 本地源文件 |
| `/etc/sing-box-openwrt-manager/subscriptions/` | 已验证的订阅缓存 |
| `/etc/sing-box-openwrt-manager/run/config.json` | 实际运行副本，所在目录为核心工作目录 |
| `/etc/sing-box-openwrt-manager/run/verified` | 健康运行副本的身份与摘要 |
| `/etc/sing-box-openwrt-manager/backups/previous.json` | 切换前的运行副本 |
| `/tmp/sing-box-openwrt-manager/` | 候选文件、锁、PID 和日志 |

## 构建与测试

使用 Go 1.23 或更高版本和 Node.js。Go 测试通过本机回环地址模拟订阅。

```sh
(cd sing-box-openwrt-manager/src && go test -race ./... && go vet ./...)
sh tests/feed.sh
node tests/views.mjs
```

Linux 构建使用 OpenWrt 25.12.2 SDK 和主机 Go 工具链，关闭 CGO。请使用空的 SDK 工作目录。

```sh
bash scripts/build-apks.sh /tmp/manager-sdk "$PWD/dist"
bash scripts/test-apks.sh /tmp/manager-test "$PWD/dist/x86_64"
```

GitHub Actions 检查五种架构的包元数据，在隔离的 x86_64 OpenWrt 用户空间测试安装、LuCI RPC、服务启停和回滚。`benchmark.txt` 对比 1.0.4 与当前实现的配置预检耗时和峰值 RSS。inspect 包含进程启动和文件读取，check 还包含 UCI、候选文件写入及 sing-box check。RSS 是单个进程的峰值统计，未加总同时运行的进程。测试不包含实际网络转发。ARM 设备仍需实机测试。

两个 Makefile 的版本号必须一致。推送到 `go-v2` 只触发构建测试。推送到 `main` 且版本高于正式版时，先用临时密钥验证当前版本到模拟下一修订版的双包升级，成功后才正式签名、测试、发布和部署软件源。

## 来源与许可

基于 [Momo v1.2.2](https://github.com/nikkinikki-org/OpenWrt-momo/tree/v1.2.2) 的 OpenWrt 服务托管和 LuCI 结构，参考 [GG](https://github.com/580132/OpenWrt-momo) 的仅核心功能划分及 [joeyijun](https://github.com/joeyijun/OpenWrt-momo) 的候选校验、缓存回退、重复写入保护与日志优化。本目录按 [GPL-3.0-or-later](LICENSE) 分发。
