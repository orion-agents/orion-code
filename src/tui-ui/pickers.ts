import { findCommand, getVisibleCommands } from '../commands';
import { createFilePickerState, getFileMentionQuery } from '../runtime/ui-view-model';
import { matchFiles } from '../services/file-glob';

export interface TuiPickerItem {
  value: string;
  label: string;
  description?: string;
}

export interface TuiFileQuery {
  base: string;
  query: string;
}

/** Only the first slash token belongs to the root command picker. */
export function getCommandToken(input: string): string | undefined {
  return /^\/[A-Za-z0-9-]*(?=\s|$)/u.exec(input)?.[0];
}

export function visibleCommandItems(query: string): TuiPickerItem[] {
  const prefix = query.toLowerCase();
  const exact = findCommand(prefix);
  const commands = getVisibleCommands('tui').filter(command =>
    [command.name, ...(command.aliases ?? [])].some(name => name.toLowerCase().startsWith(prefix))
  );
  if (exact && commands.includes(exact)) {
    commands.splice(commands.indexOf(exact), 1);
    commands.unshift(exact);
  }
  return commands.map(command => ({
    value: command.name,
    label: `/${command.name}`,
    description: command.description,
  }));
}

export function getFileQuery(input: string): TuiFileQuery | null {
  return getFileMentionQuery(input);
}

export function visibleFileItems(cwd: string, input: string): TuiPickerItem[] {
  const fileQuery = getFileQuery(input);
  if (!fileQuery) return [];
  const state = createFilePickerState({
    input,
    files: matchFiles(fileQuery.query, cwd, { limit: 80 }),
    maxVisibleItems: 80,
  });
  return (
    state?.visibleItems.map(item => ({
      value: item.value,
      label: item.label,
      description: item.description,
    })) ?? []
  );
}
