# sing-box-openwrt-manager

1.0.4-r1，面向 OpenWrt 25.12。服务包 `sing-box-openwrt-manager` 使用系统的 `/usr/bin/sing-box`，界面包 `luci-app-sing-box-openwrt-manager` 在 LuCI 的「服务」下提供入口。安装包依赖系统提供的 sing-box。签名 APK 发布在 [GitHub Releases](https://github.com/Oterea/sing-box-openwrt-manager/releases)。

## 安装与升级

适用于 OpenWrt / ImmortalWrt 25.12。两个管理包均为 `noarch`，不区分 R2S 和 x86。请先用 APK 安装适合设备的 `sing-box` 核心。

### 首次安装

```sh
wget -O - https://oterea.github.io/sing-box-openwrt-manager/install.sh | sh
```

`install.sh` 先运行 `feed.sh`，再安装服务和 LuCI。脚本不主动启动服务、修改 Momo 或切换核心。首次安装后刷新 LuCI，在「服务」中打开「sing-box manager」。

### 已经手动安装过 APK

首次接入软件源或切换镜像时执行一次。

```sh
wget -O - https://oterea.github.io/sing-box-openwrt-manager/feed.sh | sh
```

`feed.sh` 校验公钥的 SHA256，安装到 `/etc/apk/keys/sing-box-openwrt-manager.pem`，在 `/etc/apk/repositories.d/customfeeds.list` 登记软件源并执行 `apk update`。重复运行会替换本项目的源，也会移除旧版独立列表中的同一条目。其他软件源保持原样。此步骤不安装或升级软件包。

### 日常升级

从 1.0.2 起，打开「运行状态 → 版本与更新」可查看管理器版本。两个包版本不一致时分别显示。点击「检查更新」刷新 APK 索引，发现新版后点击「立即更新」并确认。升级完成后页面自动刷新。管理器正在托管的核心会重启。此操作只指定管理器和 LuCI 两个包，不切换 sing-box 核心频道。

从旧版首次升级或使用命令行时，先模拟升级。

```sh
apk update
apk upgrade --simulate sing-box-openwrt-manager luci-app-sing-box-openwrt-manager
```

确认模拟结果符合预期后再执行。若管理器正在托管核心，升级会重启该实例。

```sh
apk upgrade sing-box-openwrt-manager luci-app-sing-box-openwrt-manager
```

### 卸载

```sh
wget -O - https://oterea.github.io/sing-box-openwrt-manager/uninstall.sh | sh
```

卸载脚本移除两个管理包、软件源条目和公钥，不使用 `--purge`，不主动删除用户 JSON。建议先备份配置。如果当前核心由本管理器托管，卸载会中断服务。

### 软件源镜像

- GitHub Pages 使用 `https://oterea.github.io/sing-box-openwrt-manager`。
- Cloudflare Pages 部署完成后，可将以上命令中的站点前缀换成 `https://sing-box-openwrt-manager.pages.dev`。请先确认 [发布记录](https://github.com/Oterea/sing-box-openwrt-manager/actions/workflows/pages.yml) 中该站点已部署。

两个站点使用相同的签名 APK、`public-key.pem` 和 `openwrt-25.12/packages.adb`。脚本使用各自站点的下载地址，选用其一即可。

## 使用边界

- 只接收完整 JSON。可直接使用 Sub-Store 输出的配置，不执行格式化、混入、字段替换或节点合并。TUN、eBPF、DNS、路由和面板均由原始 JSON 与核心决定。
- 管理器不生成防火墙规则，不修改 dnsmasq、网络接口、系统 crontab 或 Momo 文件。sing-box 自身仍会按配置接管网络。使用 eBPF 前需自行准备兼容核心和系统环境。
- 默认关闭开机启动，初始未选配置。检测到其他 sing-box 进程时拒绝首次接管。只停止 sing-box manager 自己的 procd 实例。不会自动迁移 Momo 的缓存、规则文件或面板目录。
- 核心以系统服务权限运行，只引入可信来源的完整配置。建议使用 HTTPS。订阅 URL 存在 UCI 中，只向可信管理员授予此 LuCI 应用的权限。导出配置、日志和系统备份可能包含凭据。

## 从配置到运行

1. 在「配置管理」新建、上传本地 JSON，或添加具名订阅并保存。可先手动更新订阅填充缓存。订阅名使用 1 到 64 位英文字母、数字或下划线。
2. 在「运行状态 → 选用配置」选择本地文件或订阅，点击「保存选择」。保存或清空选择不会立即切换服务。「运行配置」显示当前核心实际使用的配置。
3. 在「运行状态」点击「检查配置」。检查操作不会切换服务。启动前应确认只有一个管理器负责 sing-box。
4. 启动后核对运行配置、PID、CPU、RSS 和面板入口。面板使用当前 LuCI 主机名和配置中的 API 端口，要求浏览器可达。Clash API 仅显示监听地址。
5. 服务运行时，切换选择并保存或编辑源文件后，点击「应用变更」。内容相同则跳过，有变化时先校验再重启或快速重载，现有连接可能中断。「重启」会强制重新启动，用于资源参数变更。
6. 「插件设置」可设开机延迟、每日重启、日志阈值和 Go 参数。GOMEMLIMIT 是软限制，留空沿用默认值。开机启动还要求 OpenWrt 的 sing-box-openwrt-manager 服务已启用。

## r7 订阅用量与诊断

订阅更新成功时，从最终响应的 `Subscription-Userinfo` 头读取用量，只显示服务商提供的数据。未返回有效用量时保留同一来源上次的记录和时间，重启设备后记录清空。不会额外请求机场地址，也不会拆分聚合订阅。

已移除独立流量查询和相应命令。旧 UCI 中的 `info_url` 和 `quota_source` 不再生效，升级不会删除已有设置。建议同时升级两个管理包并刷新 LuCI 页面。

### 导出诊断包

在「运行状态」点击「导出诊断包」下载 `.tar.gz` 文件。该操作需要 sing-box manager 的管理权限。导出过程在路由器本地完成，临时目录在打包后删除。

| 文件 | 内容 |
|---|---|
| `system.json` | 系统、内核、CPU 架构、管理包与 sing-box 版本、内存概况 |
| `service.json` | 运行状态、资源限制、配置类型、订阅更新状态汇总 |
| `events.json` | 每个日志最近 64 KiB 中错误、超时、DNS 502/429、Smart 超时和回滚的匹配行数 |

DNS 统计匹配 HTTP 状态描述，忽略单独的请求编号。Smart 超时包括 `context deadline exceeded`。事件按匹配行数统计，适合初筛，不能用于确定错误原因或累计故障次数。包内不包含原始日志、JSON 配置、订阅地址、机场名称、流量数值或密钥。分享前仍建议核对系统信息。

## r5 升级与操作

- 请同时升级服务包和 LuCI 包并刷新页面。APK 升级时，已停止的核心保持停止，运行中的核心会校验配置并重启，现有连接可能中断。开机启动偏好保持原值。
- 本地 JSON 上传上限为 8 MiB。配置和完整日志通过 48 KiB 分块传输。上传使用临时空间，收齐并检查 JSON 后才替换目标文件。
- LuCI 禁止删除当前选中或运行中的订阅。请先切换配置并应用，再删除旧订阅。直接编辑 UCI 不经过此保护。
- 定时器按分钟独立触发。不同分钟的任务允许并行，同名订阅仍受文件锁保护。后台任务初始化失败会返回错误，未能启动的任务约 15 秒后提示失败。
- 只更改资源参数后，点击「应用变更」会提示重启。重新打开进程资源限制页可查看当前进程实际软硬限制，nofile 上限取自系统 nr_open。

## r4 新增功能

### 快速重载

在「插件设置 → 常规设置」开启「快速重载」，默认关闭。配置变更时，「应用变更」及订阅自动应用会尝试向运行中的核心发送 `SIGHUP`。MiChongs 会在同一进程内重建实例，现有连接可能中断。显式重启、定时重启及 JSON 与资源参数同时变化时采用完整重启。

检查 PID、入站就绪状态以及指定 TCP 监听端口是否由新套接字接管，检查失败时尝试恢复旧配置。缺少可探测监听端口的配置只能依赖 PID 和现有入站检查。调整 Go 环境变量或进程限制后请手动重启。

### 定时任务

「插件设置 → 定时任务」可分别启用定时重启和定时清理日志。选择每天、每周或自定义 Cron，按路由器本地时间执行。关闭任务并保存会清除对应计划。清理日志保留最近一次配置检查失败记录，日志大小上限继续单独生效。订阅更新计划在「配置管理」中单独设置。

旧版每日重启时间仍可使用，同时存在 Cron 时以 Cron 为准。仅查看或修改其他设置会保留原计划。修改计划后，每日重启写入 `restart_at`，其他计划写入对应的 `restart_cron` 或 `clear_cron`。

| 表达式 | 执行时间 |
|---|---|
| `0 */6 * * *` | 每天 0、6、12、18 点 |
| `30 4 * * 1-5` | 周一至周五 04:30 |
| `0 3 * * 0` | 周日 03:00 |

使用本地时间与五段数字格式，支持星号、逗号列表、数字范围和斜杠步长。星期日可写 0 或 7。月中日期与星期都指定具体范围时满足其一即可。只解析时间，不执行附加命令。继续使用 sing-box manager 内部时钟，不写入系统 crontab。

### 进程资源限制

「插件设置 → 资源限制」集中设置 Go 内存软限制和 CPU 并行度，修改后须保存并应用，再重启核心。进程资源限制区显示运行中核心的当前软、硬限制，未运行时显示「—」。可设置文件描述符数（nofile）、进程数（nproc）、虚拟地址空间（as）、数据段（data）及栈（stack）的软硬限制。通过 procd 仅传给核心实例。全部留空时继承系统值。只填软限制时保留继承的硬限制。设置硬限制时需要填写软限制，硬限制不能更低。

内存类单位为 KiB。除 nofile 外可填 `unlimited`。Linux 对 root 的进程数限制有例外，实际生效值受内核和权限影响。地址空间上限不等于常驻内存，设置过低可能阻止 Go 核心启动。

## r3 升级注意事项

- LuCI 新增依赖 `ucode-mod-digest`，用于按当前订阅地址及 User-Agent 匹配内存中的状态记录。修改来源后，旧来源的成功时间和失败信息不再显示。
- r2 的同源订阅缓存仍可使用。请在升级后完成一次正常启动，让 r3 记录健康配置标记。冷启动失败时，仅在配置标识、来源及运行副本摘要都匹配且重新校验通过时尝试恢复。恢复后请检查原始订阅或本地文件，下次启动仍会按原选择重试。
- 更新需写入新缓存时，先在缓存目录预写并比对内容。启用了自动应用且服务运行时，核心就绪后才提交缓存。提交失败会尝试恢复原服务。该机制处理检测到的操作错误，无法保证突然断电时多个文件同时完成更新。
- 同分钟的定时重启和当前订阅刷新共用一次下载。优先缓存且关闭自动应用时，仍用可用的缓存重启，随后只更新缓存。并发刷新只复用等待期间完成的同源下载，纯缓存操作不产生下载编号。
- 「运行日志」增加「最近一次检查失败」，保留最近一次失败的前 64 KiB，成功检查不会覆盖它。TCP 监听端口归属由一次 ucode 扫描统一核对。

## 更新与恢复

- 远程请求支持 User-Agent、超时和重试。单份下载上限 8 MiB。默认优先使用有效缓存。启动时如已有缓存并请求远程，单次请求最多 10 秒且不重试，失败后再验证缓存。
- 默认要求至少一个入站。「插件设置」还可选择强制透明代理入站或兼容无入站配置。所有模式都执行结构检查和 `sing-box check`。本地编辑保存只验证 JSON 对象，启用时执行完整检查。
- 缓存按订阅名和 URL、User-Agent 的 SHA-256 摘要区分。r1 的旧缓存没有来源标记，升级后首次使用必须联网。成功写入新缓存后才清理同名旧缓存。删除订阅不会自动删除磁盘文件。
- 同名订阅使用独立文件锁。并发请求最多等待 10 秒，可复用先完成的有效更新。不同订阅能并行下载，服务切换串行执行。「更新全部」逐个处理。停止请求使已在下载中的旧启动请求失效。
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

## 发布新版和软件源

同步修改两个包的 `Makefile` 中的 `PKG_VERSION` 或 `PKG_RELEASE`，然后推送到 `main`。版本高于最新正式版时，GitHub Actions 会自动构建、签名并验证全新安装和跨版本升级，再创建 GitHub Release 和部署两个软件源。同版本推送仍会执行常规构建和测试。

`Publish manager feeds` 从最新正式 Release 下载两个 APK、索引和校验清单，核对 SHA256，通过隔离安装和卸载测试后部署。发布新版、推送脚本更新或手动运行该工作流均可刷新站点，无需重新签名。

Cloudflare 部署使用仓库 Actions Secrets `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`（目标账户的 Pages 编辑权限）。首次部署自动创建生产分支为 `main` 的 Direct Upload 项目 `sing-box-openwrt-manager`。缺少凭据时仅发布 GitHub Pages，补齐后手动运行工作流即可。

## 构建与测试

GitHub Actions 使用 OpenWrt 25.12.2 SDK 构建两个 `noarch` APK。工作流会在隔离的 OpenWrt 用户空间安装软件包、运行服务及回归测试，并把 APK 和 SHA256 清单上传到当次运行的 Artifacts。也可以在 Actions 页面手动运行「Build and test APKs」。

在 Linux 上可用 `bash scripts/build-apks.sh /tmp/manager-sdk "$PWD/dist"` 执行同一构建。sing-box 依赖的最低版本用于 APK 解析，具体 JSON 仍需用兼容的核心检查。

普通构建工作流的测试包未签名。发布工作流用独立公钥验证软件源安装和旧版升级，通过后再发布签名包。首次安装会使用新的 UCI 文件和配置目录。已有管理器请先停用，备份需要保留的设置和 JSON，再导入新管理器。停用前已运行的核心仍由原服务负责。

在本目录运行以下测试。需要带 fs、uci 和 digest 模块的 ucode、sing-box 和 Node.js。完整测试在 Linux 下运行，需要 flock、curl、Python 3 和可用的本地回环端口 31897、31898。

```sh
sh tests/feed.sh
sh tests/service.sh
sh tests/rpc.sh
sh tests/tasks.sh
sh tests/clock.sh
sh tests/linux.sh
node tests/views.mjs
```

## 来源与许可

基于 [Momo v1.2.2](https://github.com/nikkinikki-org/OpenWrt-momo/tree/v1.2.2) 的 OpenWrt 服务托管和 LuCI 结构，参考 [GG](https://github.com/580132/OpenWrt-momo) 的仅核心功能划分及 [joeyijun](https://github.com/joeyijun/OpenWrt-momo) 的候选校验、缓存回退、重复写入保护与日志优化。TUN 检查直接复用了 joeyijun 的 tun_link_is_up 和 wait_for_tun，订阅锁沿用其独立锁文件及限时等待机制。订阅状态参考 GG 的 subscription_status_section，改用内存文件记录。本目录按 [GPL-3.0-or-later](LICENSE) 分发。
