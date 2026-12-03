/**
 * orion code - TodoWrite Tool
 *
 * Manage task progress during coding sessions.
 *
 * The caller owns the checklist state. The production runtime saves it in TaskContext.
 */

import { buildTool, type OrionCodeTool } from '../framework/tool';
import type { TodoItem, TodoWriteAdjustment, ToolStateStore } from '../framework/tool-state';
import { LOCAL_VERIFICATION_KINDS } from '../framework/verification-command';

// ============================================================================
// TodoWrite Tool
// ============================================================================

const TODO_PROMPT = `Use this tool to create and manage a structured task list for your current coding session. This helps you track progress, organize complex tasks, and demonstrate thoroughness to the user.

## When to Use This Tool

If the task context requires a checklist, create it before changing the workspace. Name the exact target paths in the implementation steps and include verification.

1. Complex multi-step tasks - When a task requires 3 or more distinct steps
2. Non-trivial tasks - Tasks that require careful planning or multiple operations
3. User explicitly requests todo list
4. User provides multiple tasks (numbered or comma-separated)
5. After receiving new instructions - Immediately capture user requirements
6. When you start working on a task - Mark it as in_progress BEFORE beginning
7. After completing a task - Mark it completed immediately

## When NOT to Use

1. Single, straightforward task
2. Trivial task with no organizational benefit
3. Purely conversational or informational

## Task States

- pending: Task not yet started
- in_progress: Currently working on (limit to ONE task at a time)
- completed: Task finished successfully

## Task Format

Each todo must have:
- content: Imperative form ("Run tests")
- activeForm: Present continuous form ("Running tests")
- status: pending | in_progress | completed

For verification steps, also include verification with the required check kinds (${LOCAL_VERIFICATION_KINDS.join(', ')}).

## Rules

- Keep at most ONE task in_progress at a time
- Mark tasks complete IMMEDIATELY after finishing
- Keep descriptions stable. To clarify an unfinished step, replace its bare filename with the exact workspace-relative path.
- Only mark a step completed after running its work and checks while it is in progress.
- An implementation step with verification requires both a file change and a passing check.
- Run each verification command directly with exec_command and use its cwd argument for the project directory. If a check fails, retry that check successfully before completing the step.`;

export const MAX_TODOS = 8;
export const MAX_TODO_TEXT = 120;

export function createTodoWriteTool(
  save: (todos: TodoItem[], blockedReason?: string) => TodoWriteAdjustment | string | void
): OrionCodeTool {
  const todoWriteTool: OrionCodeTool = buildTool({
    name: 'todo_write',
    description: `Update the todo list for the current session.

${TODO_PROMPT}`,
    parameters: {
      type: 'object',
      properties: {
        blockedReason: {
          type: 'string',
          description:
            'Report a concrete blocker and finish the current turn with the active step open.',
        },
        todos: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_TODOS,
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'Concise step in imperative form.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              activeForm: { type: 'string', description: 'Step in present continuous form.' },
              verification: {
                type: 'array',
                description: 'Check kinds that must pass before completing this step.',
                minItems: 1,
                maxItems: LOCAL_VERIFICATION_KINDS.length,
                items: { type: 'string', enum: [...LOCAL_VERIFICATION_KINDS] },
              },
            },
            required: ['content', 'status', 'activeForm'],
          },
        },
      },
      required: ['todos'],
    },
    execute: async args => {
      let todos: TodoItem[];
      const rawTodos = args.todos;
      if (Array.isArray(rawTodos)) {
        todos = rawTodos as TodoItem[];
      } else {
        try {
          todos = JSON.parse(rawTodos as string);
        } catch {
          return { success: false, output: '', error: 'todos must be a valid JSON array' };
        }
      }

      if (!Array.isArray(todos) || todos.length === 0 || todos.length > MAX_TODOS) {
        return { success: false, output: '', error: `Provide 1 to ${MAX_TODOS} todos.` };
      }

      const normalized: TodoItem[] = [];
      for (const todo of todos) {
        if (!todo || !isValidTodoText(todo.content) || !isValidTodoText(todo.activeForm)) {
          return {
            success: false,
            output: '',
            error: `Each todo needs non-empty content and activeForm strings of up to ${MAX_TODO_TEXT} characters.`,
          };
        }
        if (!['pending', 'in_progress', 'completed'].includes(todo.status)) {
          return { success: false, output: '', error: `Invalid status: ${todo.status}` };
        }
        const verification = todo.verification;
        if (
          verification !== undefined &&
          (!Array.isArray(verification) ||
            verification.length < 1 ||
            verification.length > LOCAL_VERIFICATION_KINDS.length ||
            verification.some(kind => !LOCAL_VERIFICATION_KINDS.includes(kind)))
        ) {
          return {
            success: false,
            output: '',
            error: `verification must contain check kinds from ${LOCAL_VERIFICATION_KINDS.join(', ')}.`,
          };
        }
        normalized.push({
          content: todo.content.replace(/\s+/gu, ' ').trim(),
          activeForm: todo.activeForm.replace(/\s+/gu, ' ').trim(),
          status: todo.status,
          ...(verification ? { verification: [...new Set(verification)] } : {}),
        });
      }

      const inProgressCount = todos.filter(t => t.status === 'in_progress').length;
      if (inProgressCount > 1) {
        return {
          success: false,
          output: '',
          error: 'Only one task can be in_progress at a time',
        };
      }

      const blocker = args.blockedReason;
      if (
        blocker !== undefined &&
        (typeof blocker !== 'string' ||
          !blocker.trim() ||
          blocker.length > 400 ||
          inProgressCount !== 1)
      ) {
        return {
          success: false,
          output: '',
          error: 'A blocker requires one active todo and a reason of up to 400 characters.',
        };
      }
      const saved =
        typeof blocker === 'string' ? save(normalized, blocker.trim()) : save(normalized);
      if (typeof saved === 'string') return { success: false, output: '', error: saved };
      const applied = saved?.todos ?? normalized;
      const completed = applied.filter(todo => todo.status === 'completed').length;
      const current = applied.find(todo => todo.status === 'in_progress');
      const output = [formatTodosForDisplay(applied), ...(saved?.warnings ?? [])].join('\n');
      return {
        success: true,
        output,
        summary: `${completed}/${applied.length} complete${current ? ` · ${current.activeForm}` : ''}`,
        metadata: { taskTodos: applied },
      };
    },
    isReadOnly: () => false,
    checkPermissions: () => {
      return { behavior: 'allow', reason: 'Todo operations are safe' };
    },
    userFacingName: args => {
      try {
        const todos = Array.isArray(args.todos)
          ? (args.todos as TodoItem[])
          : (JSON.parse(args.todos as string) as TodoItem[]);
        return `Update ${todos.length} todos`;
      } catch {
        return 'Update todos';
      }
    },
  });
  return todoWriteTool;
}

function isValidTodoText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TODO_TEXT && value.trim().length > 0;
}

export function createTodoTools(state: ToolStateStore): OrionCodeTool[] {
  return [createTodoWriteTool(todos => state.set({ todos }))];
}

/** Get current todos (for UI display) */
export function getCurrentTodos(state: ToolStateStore): TodoItem[] {
  return state.getSnapshot().todos;
}

/** Format todos for display */
export function formatTodosForDisplay(todos: TodoItem[]): string {
  if (todos.length === 0) return 'No active tasks';

  const lines: string[] = [];
  lines.push('Tasks:');
  lines.push('');

  for (let i = 0; i < todos.length; i++) {
    const todo = todos[i];
    const icon = todo.status === 'completed' ? '✅' : todo.status === 'in_progress' ? '⏳' : '⬚';
    lines.push(
      `${i + 1}. [${icon}] ${todo.status === 'in_progress' ? todo.activeForm : todo.content}`
    );
  }

  return lines.join('\n');
}

export type { TodoItem };
