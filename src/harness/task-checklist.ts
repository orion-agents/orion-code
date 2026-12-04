import { basename, isAbsolute } from 'path';
import type { TodoItem } from '../framework/tool-state';
import type { TaskTodoItem } from './types';
import { isVerificationReplacement, workspaceArtifactPath } from './verification';

const writeInstruction =
  /^(?:(?:please|first|then|also)\s+)*(?:implement|add|apply|edit|update|modify|change|adjust|fix|refactor|migrate|remove|rename|replace|rewrite|create|patch|write|wire|introduce|optimi[sz]e)\b|^(?:(?:请|帮我|先|再|同时)\s*)*(?:实现|开发|接入|新增|添加|应用|修改|改动|更新|调整|修复|重构|迁移|移除|删除|替换|重写|创建|编写|优化)/iu;
const multipleChanges =
  /\b(?:multi[- ](?:file|step)|cross[- ]file|multiple files|several files|across (?:the )?(?:files|modules|packages))\b|跨文件|跨模块|多步骤|多个文件|多处改动/iu;
const pathToken = /\x60[^\x60\r\n]+\x60|[\w.\/-]+/gu;
const fileExtension = /\.[a-z][a-z0-9]{0,7}$/iu;
const referenceClause =
  /\s+(?:to (?:match|follow|use)|based on|according to|using|after reading|as (?:in|described in))\s+|(?:，|\s)*(?:参考|参照|依据|基于|对照|按照)/iu;
const checkInstruction = /^(?:(?:verify|validate|check|review)\b|验收|验证|核对|检查|审阅)/iu;
const sameFileScope =
  /^(?:(?:edit|modify|change|update)\s+(?:only\s+)?(?:this|that|the same)\s+file(?:\s+only)?|(?:只)?(?:修改|编辑|更新)(?:这个|该|同一)文件)[.,，。]?$/iu;

export const TASK_CHECKLIST_REQUIRED =
  'Create an execution checklist with todo_write before changing the workspace. Include the implementation work and a verification check. You can inspect files first.';

export function supportsExecutionChecklist(mode: string): boolean {
  return mode === 'build' || mode === 'auto' || mode === 'goal';
}

export const TASK_RECOVERY_STRATEGY_HISTORY_LIMIT = 4;

/** Deferral is applied from explicit user input. Tool arguments cannot defer work. */
export function requestedTaskDeferral(input: string): 'first' | 'current' | 'all' | undefined {
  const text = input.trim();
  if (
    /^(?:please\s+)?(?:defer|postpone|pause)\s+(?:the\s+)?remaining\s+(?:tasks|steps)[.!]?$/iu.test(
      text
    ) ||
    /^(?:请\s*)?(?:暂缓|推迟|暂停)(?:其余|其他|剩余|后续)(?:任务|步骤)[。！]?$/u.test(text)
  ) {
    return 'all';
  }
  const limited =
    /^(?:please\s+)?(?:finish|complete|do)\s+(?:only\s+)?(?:the\s+)?(first|current)\s+step(?:\s+only)?\s*[,;.，；]\s*(?:defer|postpone|leave)\s+(?:the\s+)?rest(?:\s+for later)?[.!]?$/iu.exec(
      text
    );
  if (limited) return limited[1].toLowerCase() === 'first' ? 'first' : 'current';
  const chinese =
    /^(?:请\s*)?先\s*(?:把|完成|做完)?\s*(第[一1]步|当前(?:这)?一步)(?:做完|完成)?[，,；;]\s*(?:其他|其余|剩余|后续)(?:的)?(?:任务|步骤)?\s*(?:先)?(?:之后再说|以后再做|稍后再做|暂缓|延期)[。！]?$/u.exec(
      text
    );
  if (chinese) return chinese[1].startsWith('第') ? 'first' : 'current';
  return undefined;
}

export function taskTodoDisplayStatus(todo: Omit<TaskTodoItem, 'id'>): string {
  if (todo.deferredReason) return 'deferred';
  return todo.status;
}

function modificationClauses(instruction: string): string[] {
  return instruction
    .replace(/^[ \t]*\x60{3}[^\r\n]*\r?\n[\s\S]*?^[ \t]*\x60{3}[^\r\n]*/gmu, '')
    .split(
      /\r?\n|[；;]|\b(?:and then|then|and(?=\s+(?:verify|test|run|check|implement|edit|update|modify|fix|refactor|create|write)\b))\b|然后|(?:再|并)(?=实现|修改|更新|修复|新增|添加|重构|删除|运行|验证|测试)/iu
    )
    .map(part => part.trim().replace(/^(?:[-*]|\d+[.、)])\s*/u, ''))
    .filter(part => writeInstruction.test(part) && !isVerificationReplacement(part));
}

function pathsInActions(actions: readonly string[]): string[] {
  return [
    ...new Set(
      actions.flatMap(action =>
        (action.split(referenceClause, 1)[0].match(pathToken) ?? [])
          .map(normalizePathToken)
          .filter(token => fileExtension.test(token))
      )
    ),
  ];
}

function normalizePathToken(token: string): string {
  return token.replace(/^\x60|\x60$|\.+$/gu, '');
}

export function requestedWorkspaceChanges(instruction: string): {
  checklistRequired: boolean;
  paths: string[];
} {
  const actions = modificationClauses(instruction);
  const paths = pathsInActions(actions);
  // A scope reminder like "edit that file only" refers to the one named
  // target and does not introduce a second implementation step.
  const distinctActions =
    paths.length === 1 ? actions.filter(action => !sameFileScope.test(action)) : actions;
  return {
    paths,
    checklistRequired:
      distinctActions.length > 1 ||
      paths.length > 1 ||
      actions.some(action => multipleChanges.test(action)),
  };
}

function isVerification(todo: TodoItem): boolean {
  return Boolean(todo.verification?.length) || checkInstruction.test(todo.content);
}

export function isImplementationTodo(todo: TodoItem): boolean {
  return modificationClauses(todo.content).length > 0;
}

interface TodoFileTarget {
  readonly declared: string;
  readonly candidates: readonly string[];
  /** Write evidence for another location may be kept until the user scope is clarified. */
  readonly unscopedBasename: boolean;
}

function isBasename(path: string): boolean {
  return !/[\\/]/u.test(path);
}

export function todoFileTargets(
  content: string,
  cwd: string,
  taskTargets: readonly string[]
): TodoFileTarget[] {
  return requestedWorkspaceChanges(content).paths.map(declared => {
    const path = workspaceArtifactPath(cwd, declared);
    if (!path) return { declared, candidates: [], unscopedBasename: false };
    const bare = isBasename(declared);
    const scoped = bare ? taskTargets.filter(target => basename(target) === path) : [];
    return {
      declared,
      candidates: scoped.length ? scoped : [path],
      unscopedBasename: bare && scoped.length === 0,
    };
  });
}

/** A clarification changes only an unresolved file token, retaining the todo and its evidence. */
export function clarifiesTodoFileTarget(
  previous: TodoItem,
  next: TodoItem,
  cwd: string,
  taskTargets: readonly string[]
): boolean {
  const original = todoFileTargets(previous.content, cwd, taskTargets);
  const replacement = todoFileTargets(next.content, cwd, taskTargets);
  if (original.length !== replacement.length) return false;
  const changed = original.flatMap((from, index) =>
    from.declared === replacement[index].declared ? [] : [{ from, to: replacement[index] }]
  );
  if (changed.length !== 1) return false;
  const [{ from, to }] = changed;
  if (!isBasename(from.declared) || isBasename(to.declared) || isAbsolute(to.declared))
    return false;
  const destination = to.candidates[0];
  return (
    destination !== undefined &&
    basename(destination) === from.declared &&
    (from.unscopedBasename || from.candidates.includes(destination)) &&
    withoutTarget(previous.content, from.declared) === withoutTarget(next.content, to.declared)
  );
}

function withoutTarget(content: string, target: string): string {
  return content.replace(pathToken, token =>
    normalizePathToken(token) === target ? '<path>' : token
  );
}

export function workspaceChangeTargets(root: string, paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths
        .map(path => workspaceArtifactPath(root, path))
        .filter((path): path is string => path !== undefined)
    ),
  ];
}

export function executionChecklistIssue(
  todos: readonly TodoItem[],
  targets: readonly string[],
  cwd: string
): string | undefined {
  const implementation = todos.filter(isImplementationTodo);
  if (!todos.some(isVerification) || implementation.length === 0) return TASK_CHECKLIST_REQUIRED;
  const planned = new Set(
    implementation.flatMap(todo =>
      todoFileTargets(todo.content, cwd, targets).flatMap(target =>
        target.candidates.length === 1 ? target.candidates : []
      )
    )
  );
  const missing = targets.filter(path => !planned.has(path));
  return missing.length ? `${TASK_CHECKLIST_REQUIRED} Include: ${missing.join(', ')}.` : undefined;
}
