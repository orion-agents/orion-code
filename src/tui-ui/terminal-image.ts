import { homedir } from 'os';
import stringWidth from 'string-width';
import type { TuiThemePreference } from '../services/global-config';
import {
  DEFAULT_STYLE,
  sanitizeTerminalText,
  type StyledRow,
  type TuiStyle,
} from '../tui-core/style';
import { pixelHunterSprite } from './pixel-mascot';

export interface TuiStartupBannerOptions {
  cwd: string;
  version: string;
  model: string;
  terminalWidth: number;
  suppressColor?: boolean;
  mascot?: boolean;
  theme?: TuiThemePreference;
}

export interface TuiMascotVisibilityOptions {
  suppressColor?: boolean;
  mascot?: boolean;
  theme?: TuiThemePreference;
}

const TITLE_STYLE: TuiStyle = {
  bold: true,
  foreground: { kind: 'rgb', r: 88, g: 190, b: 255 },
};
const DETAIL_STYLE: TuiStyle = { dim: true };

/** Build startup rows in the same cell model as the conversation. */
export function layoutTuiStartupBanner(options: TuiStartupBannerOptions): StyledRow[] {
  const width = Math.max(1, Math.floor(options.terminalWidth));
  return startupLines(options).map((line, index) => [
    {
      text: truncateCells(line, width),
      style: options.suppressColor ? DEFAULT_STYLE : index === 0 ? TITLE_STYLE : DETAIL_STYLE,
    },
  ]);
}

function startupLines(options: TuiStartupBannerOptions): string[] {
  const version = sanitizeBannerField(options.version);
  const model = sanitizeBannerField(options.model);
  const cwd = sanitizeBannerField(shortenHomePath(options.cwd));
  const mascot = shouldRenderTuiMascot(options) && options.terminalWidth >= 54;
  const textWidth = Math.max(1, options.terminalWidth - (mascot ? 8 : 1));
  const details = [
    'ORION CODE | 猎户座',
    `v${version}  model ${model}`,
    `project ${cwd}`,
    ...packBannerHints(
      ['/ commands', '@ files', '? shortcuts', 'Ctrl+O tools', 'Ctrl+T history'],
      '   ',
      textWidth
    ),
    ...packBannerHints(
      ['Enter steer', 'Tab queue while working', 'Ctrl+C twice exits'],
      ' · ',
      textWidth
    ),
  ];
  if (!mascot) return details;
  const sprite = pixelHunterSprite('ready');
  return details.map((line, index) => `${sprite[index] ?? '     '}  ${line}`);
}

function packBannerHints(hints: readonly string[], separator: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const hint of hints) {
    const next = line ? `${line}${separator}${hint}` : hint;
    if (line && stringWidth(next) > width) {
      lines.push(line);
      line = hint;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function sanitizeBannerField(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

/** Keep the brand character optional and textual in accessibility/fallback modes. */
export function shouldRenderTuiMascot(options: TuiMascotVisibilityOptions): boolean {
  return options.mascot !== false && !options.suppressColor && options.theme !== 'classic';
}

function shortenHomePath(path: string): string {
  const home = homedir();
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function truncateCells(value: string, maxWidth: number): string {
  if (stringWidth(value) <= maxWidth) return value;
  if (maxWidth <= 1) return '…'.slice(0, maxWidth);

  let result = '';
  for (const character of Array.from(value)) {
    if (stringWidth(`${result}${character}…`) > maxWidth) break;
    result += character;
  }
  return `${result}…`;
}
