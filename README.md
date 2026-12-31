# sing-box OpenWrt Manager

在 LuCI 中管理 sing-box 核心、本地 JSON 配置和远程订阅。支持直接使用 Sub-Store 输出的完整配置。

**首次安装**请先[检查系统版本和架构](#安装前准备)，再按下表选择一种方式。已安装 2.x 的用户可直接查看[升级管理器](#升级管理器)。

| 使用场景 | 安装方式 | 是否添加软件源 |
| --- | --- | --- |
| 首次安装，希望以后在 LuCI 更新 | [快速安装](#快速安装)（推荐） | 自动添加 |
| 想自行选包，或为手动安装的 2.x 接入更新 | [仅添加软件源](#仅添加软件源) | 只配置软件源 |
| 路由器无法访问项目软件源，可用电脑传文件 | [手动安装签名包](#手动安装签名包) | 不添加 |

## 目录

- **安装** · [安装前准备](#安装前准备) · [快速安装](#快速安装) · [仅添加软件源](#仅添加软件源) · [手动安装签名包](#手动安装签名包)
- **使用** · [核心管理](#核心管理) · [首次启动](#首次启动) · [升级管理器](#升级管理器) · [卸载](#卸载) · [使用边界](#使用边界)
- **设置** · [操作与设置](#操作与设置) · [快速重载](#快速重载) · [定时任务](#定时任务) · [进程资源限制](#进程资源限制)
- **排查问题** · [订阅用量与诊断](#订阅用量与诊断) · [导出诊断包](#导出诊断包) · [更新与恢复](#更新与恢复) · [文件路径](#文件路径)
- **项目** · [构建与测试](#构建与测试) · [来源与许可](#来源与许可)

## 安装前准备

适用于使用 APK 的 **OpenWrt / ImmortalWrt 25.12**。2.0 仅支持全新安装，不提供从 1.x 直接升级或迁移数据的功能。已有 1.x 的用户请先备份配置和订阅信息。

用 root 通过 SSH 登录路由器，检查系统版本和软件包架构。

```sh
grep -E '^DISTRIB_(RELEASE|ARCH)=' /etc/openwrt_release
```

Manager 可以独立安装。安装时无需预装 sing-box，也不会自动安装或替换核心。支持的五种架构见[安装包对照表](#手动安装签名包)。

## 快速安装

> 本文的 `wget -O - … | sh` 命令会边下载边执行。网络中断时，部分命令可能已经执行。如果需要先检查脚本，请将脚本下载到本地，确认下载成功并核对内容后再执行。

以下两个地址任选一个。脚本根据 `DISTRIB_ARCH` 选择软件源，校验公钥、刷新索引，随后安装管理器服务和 LuCI 界面。

**Cloudflare Pages（推荐）**

```sh
wget -O - https://sing-box-openwrt-manager.pages.dev/install.sh | sh
```

**GitHub Pages（备用）**

```sh
wget -O - https://oterea.github.io/sing-box-openwrt-manager/install.sh | sh
```

安装成功后直接前往[首次启动](#首次启动)，无需重复添加软件源。

## 仅添加软件源

此步骤只安装公钥、配置软件源并刷新索引。已手动安装两个 2.x 包的用户执行后即可使用[管理器更新](#升级管理器)。

```sh
wget -O - https://sing-box-openwrt-manager.pages.dev/feed.sh | sh
```

如果上面的地址无法访问，可改用 GitHub Pages。

```sh
wget -O - https://oterea.github.io/sing-box-openwrt-manager/feed.sh | sh
```

尚未安装管理器时，在 LuCI 软件包页面搜索并安装 `luci-app-sing-box-openwrt-manager`，或通过 SSH 同时安装两个包。

```sh
apk add sing-box-openwrt-manager luci-app-sing-box-openwrt-manager
```

## 手动安装签名包

1. 在电脑上打开[最新正式版](https://github.com/Oterea/sing-box-openwrt-manager/releases/latest)，展开 **Assets**。按路由器的 `DISTRIB_ARCH` 下载一个压缩包，另行下载同一版本的 `SHA256SUMS` 和[项目公钥](https://raw.githubusercontent.com/Oterea/sing-box-openwrt-manager/main/public-key.pem)。
2. 将这三个文件上传到路由器的 `/tmp/`，保留文件原名。每个压缩包都包含对应架构的服务包和通用 LuCI 包。系统缺少其他依赖时，APK 仍需访问系统软件源。

| DISTRIB_ARCH | 下载文件 |
| --- | --- |
| `x86_64` | `x86_64.tar.gz` |
| `aarch64_cortex-a53` | `aarch64_cortex-a53.tar.gz` |
| `aarch64_generic` | `aarch64_generic.tar.gz` |
| `aarch64_cortex-a72` | `aarch64_cortex-a72.tar.gz` |
| `arm_cortex-a7_neon-vfpv4` | `arm_cortex-a7_neon-vfpv4.tar.gz` |

在路由器 SSH 中执行以下命令。任一校验失败时会停止安装，请核对文件版本、架构和公钥。

```sh
(
    set -eu
    cd /tmp
    . /etc/openwrt_release
    archive="${DISTRIB_ARCH}.tar.gz"
    dir=$(mktemp -d /tmp/sbm.XXXXXX)
    awk -v file="$archive" '$2 == file { print; found=1 } END { exit !found }' SHA256SUMS > "$dir/archive.sha256"
    sha256sum -c "$dir/archive.sha256"
    echo '6024c1ff415886496588c4c72786b741d418ccc1534f4beec461b8add7369e15  public-key.pem' | sha256sum -c -
    tar -xzf "$archive" -C "$dir"
    (cd "$dir" && sha256sum -c SHA256SUMS)
    mkdir -p /etc/apk/keys
    cp public-key.pem /etc/apk/keys/sing-box-openwrt-manager.pem
    apk add "$dir"/*.apk
)
```

手动安装后，如需通过 LuCI 检查和安装后续更新，请再[添加软件源](#仅添加软件源)。

## 核心管理

打开 **服务 → sing-box manager → 核心管理**。页面显示本机核心版本、安装方式、文件路径和设备架构。底部完整展示 `sing-box version` 输出，可直接复制。

本页只接入 [wrtbox](https://github.com/Oterea/wrtbox)。当前提供 `x86_64` 和 `aarch64_generic` 两种 APK 架构。其他架构仍可使用已有核心和查看构建信息。

1. 选择稳定版、测试版或 MiChongs（Smart + eBPF），下载方式可设为自动选择、GitHub 代理、GitHub 直连或服务器。
2. 点击「保存并刷新」。管理器先验证目标频道的签名索引，再替换 `customfeeds.list` 中的 wrtbox 条目。一次启用一个频道，保留其他软件源。此操作不会安装核心或重启服务。
3. 核对可用版本，再点击安装、更新、切换、降级或重新安装并确认。后续可点击「检查更新」刷新索引。降级或退出 MiChongs 频道前，请确认配置能在目标版本运行。
4. 已运行的托管核心会短暂中断，管理器使用原运行配置重新校验并启动。停止状态下安装不会启动核心。失败时尝试恢复先前的安装包或核心文件。若仅恢复了文件，请核对 APK 记录后再操作。

## 首次启动

已准备好兼容核心时无需重复安装。Manager 直接检查 `/usr/bin/sing-box` 是否存在且可执行，无需特定的 APK 包名。尚未安装时可使用[核心管理](#核心管理)页面。

手动安装的核心或指向它的符号链接也可以使用。执行 `/usr/bin/sing-box version` 确认能正常运行。配置检查和订阅更新也会调用核心执行 `sing-box check`。

刷新 LuCI，打开 **服务 → sing-box manager**。首次安装默认未选择配置，开机启动也默认关闭。

> 如果正在使用 Momo 或其他管理器，可先完成配置检查。点击「启动」前，请停止原服务并关闭其开机自启，避免两个管理器同时接管核心。切换期间网络可能短暂中断。

1. 在「配置管理」新建、上传本地 JSON，或添加具名订阅并保存。可先手动更新订阅填充缓存。订阅显示名支持 1 到 64 个字符，可使用中文、空格、短横线及括号等，不能重复或包含尖括号、控制字符。编辑名称会保留内部标识、缓存和当前选择。
2. 在「运行状态 → 选用配置」选择本地文件或订阅，点击「保存选择」。保存或清空选择不会立即切换服务。「运行配置」显示当前核心实际使用的配置。
3. 在「运行状态」点击「检查配置」。检查操作不会切换服务。启动前应确认只有一个管理器负责 sing-box。
4. 点击「启动」，核对运行配置、核心版本、CPU、RSS 和面板入口。面板使用当前 LuCI 主机名和配置中的 API 端口，要求浏览器可达。Clash API 仅显示监听地址。
5. 服务运行时，切换选择并保存或编辑源文件后，点击「应用变更」。内容相同则跳过，有变化时先校验再重启或快速重载，现有连接可能中断。「重启」会强制重新启动，用于资源参数变更。
6. 「插件设置」可设开机延迟、每日重启、日志阈值和 Go 参数。GOMEMLIMIT 是软限制，留空沿用默认值。开机启动还要求 OpenWrt 的 sing-box-openwrt-manager 服务已启用。

## 升级管理器

在 **运行状态 → 管理器更新** 点击「检查更新」，发现新版后点击「立即更新」。也可以在 SSH 中执行以下命令升级已安装的 2.x 管理器。

```sh
apk update && apk upgrade sing-box-openwrt-manager luci-app-sing-box-openwrt-manager
```

管理器正在托管的核心会重启，现有连接可能中断。以上命令不用于从 1.x 迁移。

## 卸载

如果管理器正在托管核心，卸载会停止该服务。以下脚本删除管理器和 LuCI 包、管理器软件源及专用公钥，并刷新 APK 索引。脚本不会主动清空本地配置和订阅缓存，重要配置请提前备份。

```sh
wget -O - https://sing-box-openwrt-manager.pages.dev/uninstall.sh | sh
```

## 使用边界

- 只接收完整 JSON。可直接使用 Sub-Store 输出的配置，不执行格式化、混入、字段替换或节点合并。TUN、eBPF、DNS、路由和面板均由原始 JSON 与核心决定。
- 管理器不生成防火墙规则，不修改 dnsmasq、网络接口、系统 crontab 或 Momo 文件。sing-box 自身仍会按配置接管网络。使用 eBPF 前需自行准备兼容核心和系统环境。
- 默认关闭开机启动，初始未选配置。检测到其他 sing-box 进程时拒绝首次接管。只停止 sing-box manager 自己的 procd 实例。不会自动迁移 Momo 的缓存、规则文件或面板目录。
- 核心以系统服务权限运行，只引入可信来源的完整配置。建议使用 HTTPS。订阅 URL 存在 UCI 中，只向可信管理员授予此 LuCI 应用的权限。导出配置、日志和系统备份可能包含凭据。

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

启动和重载从 25 毫秒间隔开始探测。能确认监听端口、TUN 或 eBPF 的新进程需要连续稳定 900 毫秒。同一进程快速重载且能确认新监听套接字时，观察窗口为 300 毫秒。只有 PID 可查，或快速重载不能区分新旧设备时，至少观察 5 秒。等待进程出现最多 4 秒，整个就绪检查限时 20 秒，满足条件即结束。进程异常、检查失败或缓存提交失败会尝试恢复旧配置及资源参数。调整 Go 环境变量或进程限制后请手动重启。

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
- 缓存按订阅内部标识和 URL、User-Agent 的 SHA-256 摘要区分。成功写入新缓存后才清理同名旧缓存。删除订阅不会自动删除磁盘文件。
- 同名订阅使用独立文件锁。并发请求最多等待同名锁 10 秒，可复用先完成的有效更新。超时后启动、重启、应用变更和检查可以使用校验通过的同源缓存。不同订阅能并行下载，服务切换串行执行。所有任务合计最多同时下载两个订阅，核心检查和服务切换各自串行执行。停止请求使已在下载中的旧启动请求失效。
- 校验通过后先备份，确认旧核心停止才替换运行文件。启动失败会尝试恢复原配置并重启先前运行的服务。恢复失败时查看应用日志和备份。恢复不会修改用户源文件或 UCI 选择。未开启自动应用时刷新只校验缓存，不启动核心。
- 运行状态会复核托管标记、进程启动时间及上次保存的健康检查项目。遇到「核心未就绪」时可查看具体原因。核心异常退出后如需重新安装，请先点「停止」清理托管状态。检测到 Momo 或系统服务等其他 sing-box 实例时，管理器会拒绝启动和安装，不会停止其他实例。
- 更新核心前先下载并模拟安装。检查版本后若运行实例或核心文件已变化，需要重新检查。更新前在运行的服务，更新后要通过配置检查和启动健康检查。失败时尝试恢复旧包及运行状态。若只能恢复可执行文件，请按日志提示核对 APK 记录。
- 启动检查持续核对 PID。TUN 检查进程持有的设备和接口 UP 标志，eBPF 检查进程的 BPF 程序描述符和显式指定的共享接口，mixed、HTTP 和 SOCKS 检查指定 TCP 端口归属。redirect、tproxy 和 direct 检查配置的 TCP 监听，tproxy 和 direct 显式指定 UDP 时也检查 UDP 套接字归属。其他入站仅检查进程。检查依赖 Linux procfs 和 sysfs，不证明 BPF 挂载点、DNS、远程节点或实际转发正常。
- 「配置管理」展示每个订阅最近一次尝试、成功更新时间和失败原因。LuCI 按任务标识轮询结果，超时后可查看应用日志。状态及任务结果放在内存中，重启设备会清空。定时任务仅在服务运行时按本地时间检查，错过不补跑。
- 「运行日志」仅轮询当前页签最后 16 KiB，可暂停、筛选、清空或下载。运行时每分钟检查日志并清空超阈值文件，默认 512 KiB，不是硬性容量上限。核心日志只包含标准输出和标准错误，单独指定的日志文件由核心管理。

### 文件路径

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

服务包 `sing-box-openwrt-manager` 使用 Go，按需执行配置校验、下载、调度、健康检查、切换、回滚和诊断。OpenWrt 通过 procd 托管系统的 `/usr/bin/sing-box` 和分钟定时脚本。Go 管理器执行完就退出。Shell 保留服务入口、定时触发和 procd 适配，ucode 负责 UCI 与 LuCI RPC。界面包 `luci-app-sing-box-openwrt-manager` 为通用的 `noarch` 包。

三个 aarch64 包使用相同的 ARM64 指令基线，按 OpenWrt 包架构分别打包。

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
