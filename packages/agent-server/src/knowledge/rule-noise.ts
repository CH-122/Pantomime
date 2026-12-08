/** 标题/摘要像校验分支规则 → 不应成节点 */
export function isRuleOrControlNoise(title: string, summary?: string): boolean {
  const t = `${title} ${summary ?? ''}`.trim();
  if (!t) return false;
  if (/(规则引擎|条件审批|审批流配置|权限配置)/.test(t)) return false;
  return (
    /^(若|如果|当).{0,40}(则|将|应|需|必须|不可|不能)/.test(t) ||
    /(不可提交|不能提交|必须填写|校验失败|未填写|为空时|为草稿时)/.test(t) ||
    /(显示隐藏|显隐|禁用按钮|loading|置灰)/i.test(t)
  );
}

export function appendConstraintToSummary(
  parentSummary: string | undefined,
  constraint: string,
  maxLen = 1200,
): string {
  const line = constraint.trim();
  if (!line) return parentSummary ?? '';
  const base = (parentSummary ?? '').trim();
  const next = base ? `${base}\n- 约束：${line}` : `约束：${line}`;
  return next.length <= maxLen ? next : `${next.slice(0, maxLen - 1)}…`;
}
