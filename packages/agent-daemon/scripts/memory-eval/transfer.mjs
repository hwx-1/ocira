// Additional synthetic project with distinct topics and nearby distractors.
// Report independently. Do not include these in the 600-case regression total.
export const transfer = [
  ["发布渠道由灰度标识 rolloutChannel 选择。", "rollout_channel 控制什么", "哪个字段决定灰度上线", "gradual release channel"],
  ["离线草稿保留七天，重连后由编辑器询问是否恢复。", "断网写的内容多久会丢", "草稿恢复要确认吗", "offline drafts"],
  ["应用主题切换时需要同步原生标题栏。", "更换配色后顶部栏没变", "切换主题还有哪里要同步", "native title bar theme"],
  ["多语言文案发布前要检查重复的翻译键。", "国际化翻译有重名怎么办", "发布前怎么检查多语言", "duplicate translation keys"],
  ["实验参数放在 config/experiments.toml。", "experiments.toml", "实验参数的保存位置", "experiment configuration file"],
  ["客户积分在签收次日到账。", "包裹到手多久能拿积分", "什么时候发放积分", "customer loyalty points"],
  ["银行卡解绑必须进行二次确认。", "移除银行卡点几次", "解绑的确认步骤", "unlink a bank card"],
  ["线上预约取消后释放对应的门诊号源。", "撤销挂号会把名额还回去吗", "线上预约取消的后续", "appointment cancellation"],
  ["门店营业时间保存为当地时区。", "店铺开关门记哪个时区", "营业时间怎么算", "store opening hours"],
  ["报销附件仅接受 PDF 和 PNG。", "报销凭证传什么格式", "报销可以附哪些文件", "expense attachments"],
  ["物流轨迹按运单号查询，入口是 traceShipment。", "查询快递到哪了", "trace_shipment 要传什么", "shipment tracking"],
  ["邮件退信曾因发件域名缺失校验配置。", "邮件被退回来怎么排查", "发件域名配置的历史问题", "email bounce"],
  ["视频播放卡顿曾通过分片预加载改善。", "播放视频不流畅怎么查", "分片预加载的场景", "choppy video playback"],
  ["进程退出时报 EPIPE，曾发现下游管道已关闭。", "EPIPE 历史原因", "程序关闭时管道报错", "broken pipe on shutdown"],
  ["移动端返回手势与横向滚动容器发生过冲突。", "侧滑返回和列表滑动冲突", "移动端横向滚动的已知问题", "back gesture conflict"],
  ["本地化构建由 pnpm i18n:compile 生成资源包。", "i18n:compile", "怎么构建本地化资源包", "localization build"],
  ["补丁包必须包含 changelog.md 和升级说明。", "补丁包要带什么文档", "changelog.md 用在哪", "patch release notes"],
  ["搜索框输入法组合期间禁止提交。", "拼音还没选词就直接搜了", "输入法组合阶段怎么处理回车", "IME composition"],
  ["页面访问埋点在路由切换完成后上报。", "切换页面什么时候发统计", "路由更新会触发什么埋点", "page view analytics"],
  ["数据库写锁等待上限是五秒。", "写锁最多等多久", "数据库锁等待超时时间", "database write lock timeout"]
];

export const beyond = [
  "把下周的日历排满", "磁盘快满了如何清理", "帮我起个英文名字", "画猫的第一步是什么", "介绍室内绿植",
  "排球的计分方法", "询问附近餐馆", "为什么海水有波浪", "说一个关于天文的笑话", "喜鹊一般在哪里筑巢",
  "苹果切开后为什么会变色", "哪个城市适合骑自行车", "面包做法", "我想学吹箫", "周末做什么运动",
  "给发布会场地选花", "如何取消一元二次方程里的常数项", "求积分的常用技巧", "飞机的升力怎么计算", "衣服破了如何打补丁",
  "原子钟的时间误差", "门锁的历史", "开门时有摩擦声怎么办", "草坪多久修剪一次", "银行大楼是什么风格",
  "围巾常用的编织手法", "哪种灯光适合阅读", "如何布置餐桌", "晚霞为什么是红的", "这个季节适合喝什么汤",
  "Which sports need a racket", "when to sow carrots", "how do birds fly", "classic piano exercises", "make a list of picnic snacks",
  "describe the periodic table", "how many moons does Mars have", "teach me to ride a bicycle", "what is photosynthesis", "how to address a letter"
];
