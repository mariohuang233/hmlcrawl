# 小爱音箱低电量语音提醒

提醒在家庭端的 Node.js 常驻爬虫内运行，和 Railway 共用现有的 MongoDB 电表读数及告警状态。家庭端收到本地新读数时立即检查，每 15 秒也会检查一次数据库里的最新读数，覆盖移动端和 Railway 上报。Home Assistant 地址和凭据仅配置在家庭端，家庭控制接口留在局域网内。Server 酱微信告警沿用各自的发送规则。

## 确认音箱可播报

在 Home Assistant 中确认 Xiaomi Miot 已识别目标音箱，并找到它的 `media_player.*` 实体。集成的 `xiaomi_miot.intelligent_speaker` 动作会请求音箱播报文本，支持情况取决于型号及其暴露的 Miot 动作。先在 **开发者工具 → 动作** 中执行一次以下配置，确认目标音箱能听到播报。 [Xiaomi Miot 动作定义](https://github.com/al-one/hass-xiaomi-miot/blob/master/custom_components/xiaomi_miot/services.yaml#L139)

```yaml
action: xiaomi_miot.intelligent_speaker
data:
  entity_id: media_player.your_speaker
  text: 小爱低电量提醒测试。
  execute: false
```

程序通过 Home Assistant REST API 获取动作响应，只有 Xiaomi Miot 返回 `service_response.code: 0` 才记录发送成功。如果集成版本只能执行动作，或型号无可用文本播报动作，需要先解决音箱接入。 [Home Assistant REST 服务调用](https://developers.home-assistant.io/docs/api/rest/#post-apiservicesdomainservice)

## 家庭端配置

更新家庭端仓库，在 `.env.local` 中配置与 Railway 一致的 `MONGO_URI` 和 `METER_ID`，再添加以下设置。用 Home Assistant 用户个人资料页生成其长期访问令牌，保存在本地配置文件中。

```dotenv
XIAOAI_VOICE_ENABLED=true
XIAOAI_HA_URL=http://homeassistant.local:8123
XIAOAI_HA_TOKEN=
XIAOAI_SPEAKER_ENTITY=media_player.your_speaker
XIAOAI_TIME_ZONE=Asia/Shanghai
XIAOAI_BEDTIME=22:30
XIAOAI_WAKE_TIME=07:00
XIAOAI_MAX_TRUSTED_KW=12
```

重启已经运行 `scripts/run-local-crawler.js` 的家庭端进程。它也可通过 `npm run crawler:local` 启动。启动日志应显示「小爱低电量监听已启动」。到达实际提醒条件后，确认能听到音箱播报，以及日志出现「小爱低电量播报已确认接收」。动作成功表示音箱接口确认接收，是否听得到声音由现场验证。

## 判断和重新播报

- 读取最近一小时的全屋剩余电量。时长预测至少需要四条读数、覆盖至少 20 分钟，且相邻读数连续，无充值、异常功率或不可信缺口。超过 `XIAOAI_MAX_TRUSTED_KW` 的平均功率视为跳变。最新读数的新鲜度沿用 `BATTERY_ALERT_MAX_DATA_AGE_MINUTES`，默认 20 分钟。只有新鲜的正数余额可触发低于 1 kWh 的余额提醒。
- 每天从设定睡前时间起检查 10 分钟，覆盖正常轮询和短时重启。用过去 28 天内、同为工作日或周末的至少三个完整夜晚，比较同一时段实测用电量的中位数。跨午夜按睡前日期计次。只有日汇总、历史断档或样本不足时，继续走日常提醒。
- 任一日常条件持续满足时，距上次确认接收满 10 分钟，重新读取最新数据后再播报。睡前和日常同次命中时仅播一次并记录两类状态。睡前条件本身每晚最多播一次。
- 每轮发送最多三次，每次重试都重新核对电量。三次失败后等待 10 分钟再允许下一轮日常尝试。MongoDB 中的独立小爱告警记录用于共享冷却、睡前日期和互斥锁。
