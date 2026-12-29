import { literal } from './github.mjs';
import { isGitHubLogin, PLUGIN_CATEGORIES } from './catalog.mjs';

// Escape package/model text before inserting it into Markdown or table cells.
function text(value, limit = 2000) {
  const source = String(value ?? '');
  const excerpt = source.length > limit ? source.slice(0, limit) + '…（节选，完整内容见报告）' : source;
  return literal(excerpt.replace(/[\\`*_{}[\]()#+.!|~-]/g, '\\$&')).replace(/\r\n|\r|\n/g, '<br>');
}

export function reviewSummary(assessment) {
  return text(assessment.summary, 4000);
}

export function runUrl(env) {
  const attempt = /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT ?? '') ? `/attempts/${env.GITHUB_RUN_ATTEMPT}` : '';
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? '') && /^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '')
    ? `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}${attempt}` : null;
}

function versionReportLink(env) {
  const url = runUrl(env);
  return url
    ? `[检查记录](${url})`
    : '详见工作流的 `version-review` artifact（`versions.json`）';
}

const severity = { critical: '严重', high: '高危', medium: '中危', low: '低危' };
const priority = { critical: 0, high: 1, medium: 2, low: 3 };

function formatFindingItem(finding) {
  const level = severity[finding.severity] ?? '风险';
  const file = typeof finding.file === 'string' && finding.file.trim()
    ? ` <code>${literal(finding.file.trim().slice(0, 240))}</code>`
    : '';
  return `- **${level}**${file}：${text(finding.reason, 800)}`;
}

/** Render only concrete problems as a Markdown bullet list; omit clean/no-issue narration. */
export function reviewIssuesSection(assessment) {
  if (!assessment) return null;
  if (assessment.status !== 'error') {
    const findings = [...(assessment.findings ?? [])]
      .filter(item => item && typeof item.reason === 'string' && item.reason.trim())
      .sort((a, b) => (priority[a.severity] ?? 4) - (priority[b.severity] ?? 4));
    const blocking = findings.filter(item => item.severity !== 'low');
    const listed = blocking.length ? blocking : findings;
    if (listed.length) {
      const lines = [];
      let size = 0;
      let shown = 0;
      for (const finding of listed) {
        if (shown >= 20) break;
        const row = formatFindingItem(finding);
        if (size + row.length > 12_000) break;
        lines.push(row);
        size += row.length;
        shown++;
      }
      if (shown < listed.length) lines.push(`- 还有 ${listed.length - shown} 条，见完整报告。`);
      return lines.join('\n');
    }
  }
  const summary = reviewSummary(assessment);
  if (!summary) return null;
  return `- ${summary}`;
}

export function versionIssueBody(report, env = process.env) {
  const mention = isGitHubLogin(report.authorGithub) ? `@${report.authorGithub} ` : '';
  const lead = report.version
    ? `${mention}<code>${literal(report.version)}</code> 这次更新暂缓，市场先保留旧版本：`
    : `${mention}这次更新暂缓，市场先保留旧版本：`;
  return [
    lead,
    reviewIssuesSection(report.assessment),
    `改完发新版到 npm 后，直接在这下面回一句就会重新检查（每小时也会自动重试）。${versionReportLink(env)}`,
  ].filter(Boolean).join('\n\n');
}

export function delistedIssueBody(report, env = process.env) {
  return [
    `<code>${literal(report.name)}</code>（原版本 <code>${literal(report.previous)}</code>）已失效，已从市场目录自动下架：`,
    reviewIssuesSection(report.assessment),
    `后续如果恢复公开 npm 包和 GitHub 仓库，可以重新提登记 Issue。${versionReportLink(env)}`,
  ].filter(Boolean).join('\n\n');
}

export function versionCommentBody(result, env = process.env) {
  const report = result.reports[0];
  if (report?.assessment?.status === 'removed') return delistedIssueBody(report, env);
  if (report && !report.assessment.approved) return versionIssueBody(report, env);
  const state = report
    ? `<code>${literal(report.version)}</code> 审查通过，${result.changed ? '已更新市场目录。' : '不过目录期间有变动，本次未写入更新。'}`
    : result.reason === 'not_registered' ? '这个插件已不在市场目录里，跳过检查。' : 'npm latest 已经是目录里的版本了，无需更新。';
  return `${state} ${versionReportLink(env)}`;
}

export function registrationBody(result, issueNumber, env = process.env) {
  const { plugin, version, assessment } = result;
  const title = text(plugin.title, 200);
  const packageUrl = `https://www.npmjs.com/package/${plugin.name}/v/${encodeURIComponent(version)}`;
  const lines = [
    `登记插件 **${title}**，首次记录版本 ${text(version, 256)}。`,
    '',
    '## 插件用途',
    '',
    text(plugin.description),
    '',
    '以上用途来自该版本的 npm 简介，由插件发布者提供。',
    '',
    '| 项目 | 内容 |',
    '| --- | --- |',
    `| npm 包及版本 | [${text(plugin.name, 214)}@${text(version, 256)}](${packageUrl}) |`,
    `| 插件分类 | ${PLUGIN_CATEGORIES[plugin.category] ?? PLUGIN_CATEGORIES.other} |`,
    `| 作者 | ${text(plugin.author.name, 200)} |`,
    `| GitHub 仓库 | [查看源码](${plugin.repository}) |`,
    '',
    '作者信息仅作署名展示，不代表身份或所有权认证。',
    '',
    '## 风险审查',
    '',
  ];
  const state = {
    approved: 'AI 静态审查通过：本次未发现达到阻断级别的风险，仍需维护者审核。',
    blocked: '审查未通过，暂缓登记或更新。',
    error: '审查未完成，暂缓登记或更新。',
  }[assessment.status] ?? '没有有效的审查结论。';
  lines.push(`**${state}**`, '', text(assessment.summary, 1200), '', '### 具体风险点', '');
  const findings = [...(assessment.findings ?? [])].sort((a, b) => (priority[a.severity] ?? 4) - (priority[b.severity] ?? 4));
  if (!findings.length) {
    lines.push(assessment.status === 'approved' ? '本次静态审查未报告具体风险项。' : '没有可用的风险条目，请查看上方原因和完整报告。');
  } else {
    lines.push('| 等级 | 文件 | 风险原因及依据 |', '| --- | --- | --- |');
    let size = 0;
    let shown = 0;
    for (const finding of findings) {
      const row = `| ${severity[finding.severity] ?? '未知'} | ${text(finding.file, 240)} | ${text(finding.reason, 800)} |`;
      if (size + row.length > 20_000) break;
      lines.push(row);
      size += row.length;
      shown++;
    }
    if (shown < findings.length) lines.push('', `共 ${findings.length} 条风险项，此处展示 ${shown} 条；其余见完整报告。`);
  }
  lines.push('', '### 检查范围', '');
  if (assessment.coverage) {
    const coverage = assessment.coverage;
    lines.push(
      `- 已向模型提交 ${coverage.inspectedFiles?.length ?? 0} 个文件；归档共 ${coverage.totalFiles ?? 0} 个文件，另有 ${coverage.omittedFiles?.length ?? 0} 个资源文件未提交。`,
      `- 代码检查${coverage.complete ? '已完成' : '未完成'}；文件清单及省略原因见完整报告。`,
      '- 仅静态读取此精确版本的发布包；不执行插件，不逐个审查依赖，也不验证运行时行为。',
    );
  } else {
    lines.push('未提供文件覆盖记录，请查看完整报告。');
  }
  const url = runUrl(env);
  lines.push(
    '',
    '静态审查通过不代表运行安全。PR 的最终检查结果以当前提交的 `market/catalog` 状态及其报告为准。',
    '',
    url ? `完整登记报告：[本次检查记录](${url}) → artifact \`registration-review\` → \`registration-${issueNumber}.json\`。` : '完整登记报告见登记工作流的 `registration-review` artifact。',
    '',
    `Closes #${issueNumber}`,
  );
  return lines.join('\n');
}
