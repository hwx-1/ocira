// Ten thousand unique operational facts in a synthetic facilities project.
// No added record answers a labelled engineering question.
export function* facilitiesFacts() {
  const sites = ["六号车间", "东侧泵房", "三期船坞", "冷却塔", "蒸馏楼", "动力站", "北厂锅炉房", "净化池", "检修库", "南侧装配线"];
  const units = ["机架", "阀门", "油箱", "滑轨", "钢缆", "开关柜", "管道", "风扇", "吊臂", "轴承"];
  const docs = ["巡检单", "保养工单", "材料清单", "计量凭证", "工时表", "报废申请", "替换记录", "消耗明细", "零件图纸", "验收报告"];
  const rules = [
    "需在交班时由班长复核", "必须同时注明工号和班次", "由值班室分派给下一班组",
    "不允许更换原先的责任人", "需要按照工位号分组", "只对工程部主管开放",
    "缺少领用人签名时禁止提交", "由专人登记并留存三个月",
    "必须附带完整的现场照片", "在月初交由品控部门汇总"
  ];
  for (const site of sites) for (const unit of units) for (const doc of docs) {
    for (const rule of rules) yield `${site}的${unit}${doc}${rule}。`;
  }
}
