import type { SessionPickerRequest } from '../runtime/ui-events';
import type { SessionMeta } from '../services/session-storage';
import type { SessionPickerPreviewMessage } from './session-picker-preview';
import type { TuiPromptState } from './state';

export interface SessionPickerOverlay {
  type: 'sessions';
  request: SessionPickerRequest;
  query: TuiPromptState;
  candidates: readonly { session: SessionMeta; searchText: string }[];
  matches: readonly SessionMeta[];
  selectedIndex: number;
  /** Undefined while the selected Session's read-only preview is pending. */
  preview?: readonly SessionPickerPreviewMessage[];
}

export function openSessionPicker(request: SessionPickerRequest): SessionPickerOverlay {
  const overlay: SessionPickerOverlay = {
    type: 'sessions',
    request,
    query: { value: '', cursor: 0 },
    candidates: request.sessions.map(session => ({
      session,
      searchText: [session.name, session.taskSummary, session.id, session.projectPath]
        .map(field => foldSearchText(field ?? ''))
        .join('\n'),
    })),
    matches: request.sessions,
    selectedIndex: 0,
  };
  const value = request.initialQuery;
  return value ? searchSessionPicker(overlay, { value, cursor: value.length }) : overlay;
}

export function searchSessionPicker(
  overlay: SessionPickerOverlay,
  query: TuiPromptState
): SessionPickerOverlay {
  if (query.value === overlay.query.value) return { ...overlay, query };
  const search = foldSearchText(query.value);
  const matches = search
    ? overlay.candidates
        .filter(candidate => candidate.searchText.includes(search))
        .map(candidate => candidate.session)
    : overlay.request.sessions;
  const previous = overlay.matches[overlay.selectedIndex];
  const selectedIndex = Math.max(
    0,
    matches.findIndex(session => session === previous)
  );
  return {
    ...overlay,
    query,
    matches,
    selectedIndex,
    preview: matches[selectedIndex] === previous ? overlay.preview : undefined,
  };
}

function foldSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}
