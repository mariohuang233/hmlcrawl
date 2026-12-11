# 米家设备用电接入

本项目直接读取中国大陆区米家云端的“日用电量”，目标设备是米家空调伴侣 2（`lumi.acpartner.mcn02`）和连接热水器的米家智能插座 3（`cuco.plug.v3`），不需要 Home Assistant、NAS、树莓派或另一项云服务，也不会读取实时功率或控制设备。

## 首次连接

在本机启动 Web 服务后，可在仪表盘的“设备用电”里点“连接米家”，或打开 [本机米家连接页](http://127.0.0.1:3000/api/xiaomi/history-probe)。如果设置了 `PORT`，请使用对应端口。按页面提示登录并完成小米要求的图片、短信或邮件验证。账号和密码只在内存中用于本次登录，后台会将小米签发的云端会话用 AES-256-GCM 加密后保存到 MongoDB。

连接成功后，本机会先保存最近约 32 天数据，Railway 启动后自动回填约 12 个月数据，之后默认每 15 分钟同步一次。首页“今日用电”会显示设备构成，“30 天趋势”和“12 个月趋势”会显示空调、热水器、其他电器以及总用电，日报、周报和月报也会附带这三项分量。

## Railway

在 Railway 仪表盘里点“连接米家”或“重新授权”，进入安全验证页后点“发送安全授权链接”。打开 Server酱发送到微信的链接，在 2 小时内开始登录，并在 15 分钟内完成验证码。旧链接失效后，可以在同一入口重新发送。发送需要配置 `SERVER_CHAN_KEY`，链接默认使用 Railway 当前公网域名，也可通过 `PUBLIC_BASE_URL` 指定仪表盘的公网地址。

Railway 继续使用当前 Node 服务和当前 `MONGO_URI` 即可，不需要新增 Service。最简配置不设置 `XIAOMI_CLOUD_ENCRYPTION_KEY`，本地与 Railway 会从同一个 `MONGO_URI` 派生相同的加密密钥；如果你决定设置独立密钥，必须先在本地和 Railway 配置完全相同的值，再执行首次连接，否则 Railway 无法解密已经保存的会话。可选变量 `XIAOMI_ENERGY_SYNC_CRON` 默认是 `*/15 * * * *`，通常无需修改。

部署后可查看 `/health` 确认 MongoDB 为 `connected`，再查看 `/api/device-energy/summary`；正常情况下会返回 `configured: true`，并包含 `air_conditioner` 和 `water_heater` 两台设备。Railway 配置固定为一个副本，避免多个实例重复请求小米云；即使某次小米云请求暂时失败，现有全屋总表、页面和报表仍会继续工作，并在后续定时任务中重试。
