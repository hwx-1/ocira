// A second project, written after tuning the original and transfer sets.
// Keep the observations separate. Never substitute these for customer data.
// Each positive has one intended fact. Include both adjacent and distant negatives.
export const audit = [
  ["采购审批超过三万元时需要财务总监复核。", "大额采购谁来签字", "采购审批多少金额才需要复核", "purchase approval threshold"],
  ["已出库订单只能走售后退货流程。", "货都发了还能直接取消单子吗", "已出库订单的退货路径", "returns after shipment"],
  ["发票抬头变更需要作废原票并重新开具。", "发票上的公司名开错了", "修改发票抬头后原票怎么处理", "correct invoice title"],
  ["仓库盘点不能覆盖已预占库存。", "清点库存时别的单子锁着的量怎么办", "仓库盘点和预占库存的约定", "reserved stock"],
  ["优惠券到期提醒由 CouponExpiryWorker 每日执行。", "优惠要过期了谁来通知买家", "CouponExpiryWorker 多久跑一次", "coupon expiration notification"],
  ["商品图片上传时先去除定位元数据。", "手机拍的商品图里会带地址吗", "商品图片上传要移除什么信息", "image location metadata"],
  ["登录验证码在连续五次错误后锁定十分钟。", "输错好几次动态码要等多久", "登录验证码错误次数限制", "login code lockout"],
  ["文件分块上传使用 upload_part_id 记录进度。", "大文件传到一半怎么接着传", "uploadPartId 有什么用", "multipart upload progress"],
  ["用户头像更新后需要清除边缘缓存。", "换过头像为什么还显示老照片", "用户头像更新后的缓存操作", "profile picture cache"],
  ["打印预览中的分页偏移曾因字体回退引起。", "打印出来的内容跑到下一页去了", "打印预览分页偏移的历史记录", "print preview pagination"],
  ["浏览器扩展在隐私窗口中关闭错误上报。", "无痕模式会发异常日志吗", "浏览器扩展在隐私窗口的行为", "private browsing error reporting"],
  ["时间选择器按 UTC 保存会议开始时间。", "会议几点开始是按哪个时区存的", "时间选择器使用的时间标准", "meeting start time zone"],
  ["客服工单超过四十八小时未处理会自动升级。", "客户求助一直没人接会转上级吗", "客服工单多久升级", "ticket escalation"],
  ["安全扫描报告在构建完成后写入 artifacts/audit.json。", "流水线跑完去哪看安全扫描结果", "artifacts/audit.json", "security scan report"],
  ["服务启动失败时先检查端口占用，历史错误码 EADDRINUSE。", "启动时提示地址被别人占了", "EADDRINUSE 的历史处理方法", "port already in use"],
  ["数据库只读连接池的指标名为 readonly_pool_wait。", "从库连接排队看哪个监控", "readonlyPoolWait 统计什么", "read only connection pool"],
  ["日志轮转按文件大小触发，阈值为五十兆。", "日志文件写到多大才换新文件", "日志轮转条件", "log rotation size"],
  ["快捷键冲突可以在 keybindings.json 中重新绑定。", "两个功能抢了同一组按键怎么处理", "keybindings.json 用途", "keyboard shortcut conflict"],
  ["代码生成器只读取 schema/order.yaml 的接口定义。", "自动生成代码时订单接口从哪来", "schema/order.yaml 被谁使用", "code generation schema"],
  ["定时任务因夏令时曾重复执行，后来改用固定偏移量。", "调表那天为什么作业跑了两次", "夏令时重复执行的历史方案", "daylight saving duplicate job"]
];

export const unrelatedAudit = [
  "如何规划采购部门的团建", "快递公司的营业地址", "普通纸张的克重", "仓库的防潮材料",
  "活动海报的配色建议", "图片的构图技巧", "修改账号头像以外的个人简介", "视频剪辑软件有哪些",
  "怎么查看 CPU 温度", "打印机更换墨盒", "浏览器书签导入方法", "帮我写一份会议纪要",
  "客服岗位简历模板", "如何整理下载目录", "港口和码头的区别", "计算机的内存条类型",
  "旅行日志怎么写", "钢琴的按键数量", "生成一组随机测试姓名", "落日摄影的最佳地点",
  "冰箱收纳技巧", "书本翻页动画原理", "自行车变速器", "贝壳的结构", "猫咪胡须的作用",
  "泡茶需要的器具", "解释什么叫比喻句", "大气环流图怎么画", "用纸折一架飞机", "城市公交线路如何规划",
  "write a polite welcome email", "how to grow rosemary", "sort a list of numbers", "read a compass",
  "book a restaurant table", "words for sunny weather", "what is a semaphore", "suggest a name for a cafe",
  "examples of musical instruments", "explain lunar phases"
];
