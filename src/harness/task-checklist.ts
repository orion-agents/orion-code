import type { TodoItem } from '../framework/tool-state';

const writeInstruction =
  /^(?:(?:please|first|then|also)\s+)*(?:implement|add|edit|update|modify|change|fix|refactor|migrate|remove|rename|replace|rewrite|create|patch|write|wire|introduce|optimi[sz]e)\b|^(?:(?:请|帮我|先|再|同时)\s*)*(?:实现|开发|接入|新增|添加|修改|改动|更新|调整|修复|重构|迁移|移除|删除|替换|重写|创建|编写|优化)/iu;
const multipleChanges =
  /\b(?:multi[- ](?:file|step)|cross[- ]file|multiple files|several files|across (?:the )?(?:files|modules|packages))\b|跨文件|跨模块|多步骤|多个文件|多处改动/iu;
const pathToken = /\x60[^\x60\r\n]+\x60|[\w.\/-]+/gu;
const fileExtension = /\.[a-z][a-z0-9]{0,7}$/iu;
const checkInstruction = /^(?:(?:verify|validate|check|review)\b|验收|验证|核对|检查|审阅)/iu;

export const TASK_CHECKLIST_REQUIRED =
  'Create an execution checklist with todo_write before changing the workspace. Include distinct implementation and verification steps. You can inspect files first.';

/** Only explicit multiple changes activate the prerequisite. Simple fixes use the normal loop. */
export function requiresExecutionChecklist(instruction: string): boolean {
  const actions = instruction
    .replace(/^[ \t]*\x60{3}[^\r\n]*\r?\n[\s\S]*?^[ \t]*\x60{3}[^\r\n]*/gmu, '')
    .split(/\r?\n|[；;]|\b(?:and then|then)\b|然后|再(?=实现|修改|更新|修复|新增|添加|重构|删除)/iu)
    .map(part => part.trim().replace(/^(?:[-*]|\d+[.、)])\s*/u, ''))
    .filter(part => writeInstruction.test(part));
  if (actions.length > 1) return true;
  const [action] = actions;
  if (!action) return false;
  if (multipleChanges.test(action)) return true;
  const paths = (action.match(pathToken) ?? [])
    .map(token => token.replace(/^\x60|\x60$|\.+$/gu, ''))
    .filter(token => fileExtension.test(token));
  return new Set(paths).size > 1;
}

export function isExecutionChecklist(todos: readonly TodoItem[]): boolean {
  const isVerification = (todo: TodoItem): boolean =>
    Boolean(todo.verification?.length) || checkInstruction.test(todo.content);
  return (
    todos.some(isVerification) &&
    todos.some(todo => !isVerification(todo) && writeInstruction.test(todo.content))
  );
}
