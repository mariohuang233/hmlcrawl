# 小爱音箱低电量语音提醒

## 已验证：小爱音箱 Pro 直接连接小米云

2026-12-12 已在真实的小爱音箱 Pro（`xiaomi.wifispeaker.lx06`）完成文本播报，用户确认实际听到语音。使用项目 MongoDB 中已有的加密小米云会话，无需 Home Assistant、家庭转发进程或重新保存密码，Railway 可直接调用小米云；该型号 [MIoT v2 规格](https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:speaker:0000A015:xiaomi-lx06:2)的服务 5、动作 1 为 `play-text`，仅传入一个文本字符串。程序严格检查设备型号、ID、在线状态与设备级响应 `code: 0`，不会将文本作为语音指令执行，也不调整音量、静音或麦克风。

在运行端配置 `XIAOAI_PROVIDER=xiaomi-cloud`、`XIAOAI_DEVICE_ID=实际设备ID`、`XIAOAI_ALERT_ENABLED=true`，其他时间与数据质量配置继续通用；不需要填写 `HA_*`。先运行 `npm run xiaoai:check -- --list` 只读查找 Pro 音箱，再运行 `npm run xiaoai:check` 验证目标，`npm run xiaoai:check -- --speak` 实际播报一句测试文本。会话失效时通过项目原有米家连接页面重新登录即可，适配器每次读取最新会话；使用与已授权服务相同的 `MONGO_URI` 和会话加密密钥。

`npm run xiaoai:e2e -- --speak` 会用随机测试电表 ID 和单独的告警状态，验证触发逻辑、一次真实播报、MongoDB 落盘、重建服务实例后冷却去重及模拟充值恢复，结束后仅清理本次随机测试状态，不向生产 Usage 写入虚构余额，不等待真实余额耗尽。它的验证读数为注入的测试数据，实际播报是明确标注的端到端测试文案；日常预测和睡前规则的边界另由模拟单测验证。

Railway 免费套餐保持 Serverless / App Sleeping 开启即可，不能关闭该开关，但这不等于服务一定会休眠。[官方休眠规则](https://docs.railway.com/deployments/serverless)按出站网络活动判断空闲，活跃数据库连接和实际工作查询均计入活动；本服务每分钟读取真实 MongoDB 余额并判断提醒，属于持续工作的轮询进程，正常数据库连接期间不会进入五至十分钟的出站空闲窗口，无需额外保活请求或升级套餐。`GET /health` 的 `xiaoai` 字段显示调度器是否运行、上次检查时间与结果，可验证部署后轮询持续执行；若数据库网络整体中断或服务被平台停用，仍须恢复连接/重启服务，免费资源额度也不能保证无限运行。

也可在其他常开电脑上运行 `npm run xiaoai:worker`，单独连接共享 MongoDB 并调用小米云，不启动其他采集或微信通知，也不需要在家庭局域网内；该可选路径不影响当前 Railway 部署。仅使用 HA 模式时，才需要下面描述的家庭局域网访问能力。

## 复用的项目机制

总表由 Node 本地/云端爬虫及移动端上报写入 `Usage`，通常每 10 分钟采集一次，每条记录含 `meter_id`、`remaining_kwh`、`collected_at`；`reading:stored` 事件通知同进程的新数据。语音服务复用这些原始余额历史和 `MAX_TRUSTED_USAGE_GAP_MINUTES` 的质量限制，不使用设备日用电总量、仪表盘自动补齐的缺口或估算用电量。原有微信低余额告警继续使用 `batteryAlertService` 和 `low-battery` 状态，默认四小时冷却，频率与接收人均未修改。

语音服务启动时检查一次，同进程收到新读数立即检查，并每分钟从共享 MongoDB 读取一次，及时发现其他进程上传的数据及 22:30 的睡前时刻；跨进程感知最多延迟一个轮询周期，实际告警能力也受总表采集间隔限制。它复用 `AlertState` 集合，用电表和音箱实体生成独立状态 ID，保存日常发送时间、睡前日期、睡前发送时间、错误、重试退避时间，以及带唯一所有者令牌的两分钟租约。MongoDB 单文档原子更新防止并发任务重复播报，成功状态跨重启保留，失效锁可自动接管，旧锁持有者不能覆盖新状态。无需建表或迁移。

## 预测和播报规则

日常低电量条件为有效余额严格小于 1 kWh；时长条件为 `当前余额 / 最近平均耗电功率 × 60` 严格小于 60 分钟。最近功率采用最近一小时至少三条记录、覆盖至少 30 分钟的实测余额差值除以实际时长，所有相邻间隔必须在可信范围内，默认最多 45 分钟。最近窗口内出现充值、非法读数、断档或超过家庭最大功率的下降跳变时，不作时长外推；仍有效的低余额条件继续工作。新读数默认最多允许 20 分钟，复用现有策略允许五分钟以内的设备时钟超前；缺失、非数值、离线、过旧、零和负值均不作为零电量提醒。

每天按家庭时区在默认 22:30 至 23:00 的检查窗口评估起床前用电量，允许短暂重启或网络中断后的补查，超过窗口不追补。默认起床为次日 07:00，可设置其他检查时间、起床时间和 IANA 时区；跨午夜的检查窗口仍归属原检查日，夏令时不存在的时刻跳过。睡前预测使用近 14 天内相同工作日/周末类型的完整夜间实测窗口，至少需要三晚，取同一当地时刻至起床时刻耗电量的平均值；只在短且可信的边界区间内插值，不以白天/睡前瞬时功率外推整夜。夜间有充值、异常跳变、断档或缺少首尾覆盖的样本整晚剔除；只有每日总量或历史不足时跳过睡前预测，日常规则照常运行。

仅低余额播报“家里还剩不到一度电，记得充值。”；时长不足一小时优先播报“按最近的用电速度，家里的电量预计还能用 40 分钟，记得充值。”，分钟数取实际估计向下取整且至少显示一分钟。仅睡前条件播报“按最近几晚的用电情况，家里的电量可能撑不到明早，睡前记得充值。”。两类同时命中只播一条，优先日常时长文案，并原子更新两类状态；即使日常仍在冷却，尚未发送的睡前额外检查也能触发一次合并播报。睡前单独命中当晚只额外播报一次，持续命中的日常条件则从上次确认接收起每十分钟再播报，每次及每次失败重试前均重读当前余额和历史，充值恢复即停止。

## 先确认音箱型号和已有 Home Assistant

以下为已有 Home Assistant 时的兼容路径；小爱 Pro 已可使用上面的直连方案。其他型号不能仅凭米家日用电采集可用就认定支持文本播报，应先在米家/小爱 App 或 HA 设备页记录完整型号、固件版本、所在账号/地区，并在已有 HA 的“开发者工具 → 动作”中确认针对该音箱的可用服务，手动播报一句测试文本且在家听到声音。

支持的两条接入路径是已有 Xiaomi Miot Auto 的 `xiaomi_miot.intelligent_speaker`，或已验证能播放到目标音箱的 `tts.speak`。前者使用 `text`、`execute: false`、`silent: false`，并设置 `throw: true` 让集成将可抛出的设备调用错误反馈给调用方；后者需要额外的 TTS 实体且音箱必须能访问 HA 生成的音频 URL。程序在每次发送前读取 `/api/services` 和目标实体，拒绝缺少服务、不存在或 `unavailable`/`unknown` 的音箱，但服务存在仍不等于每一款型号都能发声，必须完成上述手动验收。

参考集成维护者的[文本播报服务定义](https://github.com/al-one/hass-xiaomi-miot/blob/master/custom_components/xiaomi_miot/services.yaml)和[设备调用实现](https://github.com/al-one/hass-xiaomi-miot/blob/master/custom_components/xiaomi_miot/media_player.py)，以及 Home Assistant 的 [TTS 说明](https://www.home-assistant.io/integrations/tts/)和 [REST API](https://developers.home-assistant.io/docs/api/rest/)。小米官方 `xiaomi_home` 与第三方 `xiaomi_miot` 是不同集成，官方集成的动作可能映射成 Notify 实体，不能假定安装官方集成就会出现 `xiaomi_miot.intelligent_speaker`；参见[官方动作映射说明](https://github.com/XiaoMi/ha_xiaomi_home#mapping-relationship-between-miot-spec-v2-and-home-assistant-entity)。若已有集成没有适用于该型号的已验证路径，先保留功能关闭，再选择合适的集成/后续适配，不需要为本功能重新部署或公开 HA。

## 家庭端部署和配置

优先在运行 `scripts/run-local-crawler.js` 的现有家庭常驻电脑上开启语音服务，该进程同时访问现有 MongoDB 与局域网 HA；Railway 保持 `XIAOAI_ALERT_ENABLED=false` 或不设置，不必新增公网家庭接口、端口转发或反向隧道。即使余额由手机或 Railway 采集，家庭端也能从同一个 MongoDB 获取更新。家庭电脑必须常开并能访问数据库和音箱/HA；不能仅在 Railway 填写一个家庭局域网 IP 就期望联通。如果已有可从 Railway 安全访问且确实支持该音箱的 HA，也可在服务端启用同一服务，但无需为了此功能将家庭接口公开。

将下列变量放入家庭端 `.env.local` 或进程管理器环境，已有 `MONGO_URI` 和 `METER_ID` 继续使用，必须与 Railway 指向相同数据库和总表。凭据只存于环境，不提交 Git、不在日志输出；独立的小爱 HA 地址和令牌优先于既有 `HA_BASE_URL`、`HA_TOKEN`。

```dotenv
XIAOAI_ALERT_ENABLED=true
XIAOAI_SPEAKER_ENTITY=media_player.your_xiaoai
XIAOAI_HA_BASE_URL=http://homeassistant.local:8123
XIAOAI_HA_TOKEN=your-long-lived-token
XIAOAI_HA_SERVICE=xiaomi_miot.intelligent_speaker
XIAOAI_TIMEZONE=Asia/Shanghai
XIAOAI_BEDTIME=22:30
XIAOAI_WAKE_TIME=07:00
XIAOAI_MAX_DATA_AGE_MINUTES=20
XIAOAI_MAX_POWER_KW=20
```

若已有可用的标准 TTS 路径，改为 `XIAOAI_HA_SERVICE=tts.speak` 并增加 `XIAOAI_TTS_ENTITY=tts.your_provider`。最大功率阈值应按实际家庭总表允许功率调整，用于识别异常下降；日常余额/时长阈值及十分钟重复间隔固定实现需求。功能默认关闭，配置无效时单独记录小爱启动失败，不影响采集和微信告警；不增加 npm 依赖。

## 验收

在家庭端项目目录运行 `npm run xiaoai:check`，只检查服务和实体，不发声；再运行 `npm run xiaoai:check -- --speak`，只向配置的目标发送一句测试文本，不改正式告警状态。确认指定音箱实际发声后运行 `npm run crawler:local`，或通过已有 PM2 重启家庭爬虫并刷新环境变量。Web 服务也支持同一功能开关，无需同时启用两个发送进程。

自动验收运行 `npm run test:xiaoai`，后端回归运行 `npm run test:backend`，完整回归运行 `npm test`。测试使用模拟音箱和共享持久化状态替身，覆盖首次提醒、双条件合并、十分钟重复、充值恢复、重启与并发去重、读数过旧/缺失/离线、充值/异常/缺口降级、有限重试、接收确认后更新时间、发送后持久化失败不立即重发、凌晨耗尽但尚余四小时的睡前提醒、每晚一次、日常冷却期间的睡前提醒、睡前/日常同时命中、样本不足、短时热水器高功率、时区与跨午夜，以及两种 HA 请求协议；不连接生产数据库，不触发 Server 酱或真实音箱。

真实触发逻辑验收可使用独立测试数据库、测试电表 ID 和目标音箱，按测试里的时间序列构造新鲜读数，分别验证低余额、余额高于一度但不足一小时、十分钟重播与充值停止；睡前可临时将检查时间设为当前家庭时间后的下一分钟，并准备至少三晚可比历史，确认额外播报一次后恢复正式时间。不要向生产历史插入虚构余额或删除生产告警状态。可在 MongoDB 的 `AlertState` 对应小爱记录查看 `last_sent_at`、`bedtime_date`、`bedtime_sent_at`、`last_error` 验证，微信 `low-battery` 记录应保持独立。

HA 单次 HTTP 请求八秒超时，每轮最多三次发送尝试，间隔一秒、两秒；失败不写发送时间，记录错误并持久化退避一分钟后下一轮再重新判断。HA 返回成功的服务响应才记发送时间，表示接口已接收，实际音量、免打扰和是否发声需在家确认。HA 没有通用的幂等播报事务：若设备已接收但响应丢失，或进程在接收成功和 MongoDB 落盘之间崩溃，无法绝对保证仅播一次；实现通过所有者锁、确认后原子更新、落盘错误不进入发送重试、保留失败租约减少重复，常规重启和任务并发均已在模拟测试覆盖。

小爱 Pro 已完成真实直连验证；其他 HA 路径的联调仍需确认完整音箱型号/固件与账号地区、HA 所在网络/集成版本、已验证的播报服务和实体 ID（标准 TTS 还需提供者实体）、家庭常驻进程及 HA 访问令牌。无需将任何真实凭据发到聊天或写入仓库。
