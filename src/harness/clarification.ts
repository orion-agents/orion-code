const englishRequestPrefix =
  /^(?:(?:please|first|then|also|just)\s+|(?:can|could|would|will)\s+you\s+|i (?:want|would like) you to\s+)+/iu;
const chineseRequestPrefix = /^(?:(?:请|麻烦你|帮我|先|再|然后|同时)\s*)+/u;
const englishQuestion = /^(?:what|why|how|who|when|where|which)\b/iu;
const chineseQuestion = /^(?:为什么|为何|谁|怎么|如何|哪些|哪个)/u;
const embeddedQuestion =
  /^(?:explain|clarify|describe)(?:\s+to me)?\s+(?:what|why|how|when|where)\s+(?:i|we|you|they)\s+(?:can|could|should|must|may|would|do)\b|^(?:解释|说明)(?:一下)?\s*(?:怎么|如何|(?:为什么|为何)(?:要|需要|必须|应该|得))/iu;
const englishExplanation =
  /^(?:explain|clarify|describe)\b|^(?:tell me|show me)\s+(?:what|why|how|who|when|where|which)\b/iu;
const chineseExplanation = /(?:什么意思|解释(?:一下|说明)?|说明一下|能否说明)/u;
const englishStatus =
  /^(?:report|show(?: me)?|tell me|summarize)\s+(?:the\s+)?(?:current\s+)?(?:context(?:\s+(?:usage|size|window))?\b|(?:task|goal|session|test|build)\s+status\b|status\b|progress\b)/iu;
const chineseStatus =
  /^(?:(?:请|帮我|报告|汇报|查看|告诉我|展示|说一下|列出|总结)(?:一下)?\s*)*(?:当前|现在|目前)?(?:的)?\s*(?:上下文|会话|任务|目标|测试|构建|验证|进度)(?:[^？?。\r\n]{0,28})(?:多少|剩余|用量|占用|状态|进度|报告一下|汇报一下|怎么样|结果)/u;
const englishExecution =
  /^(?:run|rerun|execute|verify|validate|check|test|build|compile|lint|typecheck|fix|implement|add|adjust|apply|edit|update|modify|change|write|create|delete|remove|replace|rename|refactor|continue|resume|retry|start|commit|merge|push|publish|deploy)\b|^(?:(?:the\s+)?(?:tests?|build|lint|ci)\b.{0,44}\b(?:must|should|needs? to|required to)\b)/iu;
const chineseExecution =
  /^(?:执行|运行|重新运行|跑(?:一下|测试|检查|验证|\s*(?:npm|pnpm|yarn|pytest))|重跑|验证|测试|检查|构建|编译|修复|实现|修改|更新|调整|添加|新增|删除|替换|改用|换成|改为|创建|写入|重构|提交|合并|推送|发布|部署|继续|接着|恢复|重试)|^(?:把|将).{1,100}(?:改为|换成|替换|修改|重跑|执行|运行|改成)|^(?:测试|构建|验证|检查).{0,24}(?:必须|需要|务必)(?:通过|成功)/u;
const actionConjunction =
  /\b(?:and then|then|and|also)\b\s*|,\s*(?=please\b|just\b)|(?:然后|并且|同时|另外|再|并)/iu;
const explicitActionConjunction =
  /\b(?:and then|then|and|also)\b\s+(?=please\b|(?:can|could|would|will)\s+you\b)|,\s*(?:and then|then|also)\b\s+|(?:然后|并且|同时|另外|再|并)(?=\s*(?:请|帮我|麻烦你))/iu;

function stripRequestPrefix(text: string): string {
  return text.trim().replace(englishRequestPrefix, '').replace(chineseRequestPrefix, '');
}

function requestsExecution(text: string): boolean {
  const action = stripRequestPrefix(text);
  return englishExecution.test(action) || chineseExecution.test(action);
}

/** Identify a question about work without treating quoted or described work as an instruction. */
export function isReadOnlyQuestion(input: string): boolean {
  const prose = input
    .replace(/^[ \t]*\x60{3}[^\r\n]*\r?\n[\s\S]*?^[ \t]*\x60{3}[^\r\n]*/gmu, ' ')
    .replace(
      /\x60[^\x60\r\n]+\x60|“[^”\r\n]+”|「[^」\r\n]+」|‘[^’\r\n]+’|"[^"\r\n]+"|(?<![\p{L}\p{N}])'[^'\r\n]+'(?![\p{L}\p{N}])/gu,
      ' reference '
    );
  const clauses = prose
    .split(/[!?？！。;；\r\n]+|\.(?=\s|$)/u)
    .map(clause => clause.trim().replace(/^(?:[-*+]|\d+[.)、])\s+/u, ''))
    .filter(Boolean);
  let sawQuestion = false;
  for (const clause of clauses) {
    const request = stripRequestPrefix(clause);
    const directQuestion = englishQuestion.test(request) || chineseQuestion.test(request);
    const question =
      directQuestion ||
      englishExplanation.test(request) ||
      chineseExplanation.test(request) ||
      englishStatus.test(request) ||
      chineseStatus.test(clause);
    if (requestsExecution(clause)) return false;
    // A list of verbs inside "why do we build and test?" describes what the
    // user is asking about. Instructions after a sentence boundary, or with
    // an explicit request marker, can still ask the agent to act.
    const conjunction =
      directQuestion || embeddedQuestion.test(request)
        ? explicitActionConjunction
        : actionConjunction;
    if (clause.split(conjunction).slice(1).some(requestsExecution)) return false;
    sawQuestion ||= question;
  }
  return sawQuestion;
}
