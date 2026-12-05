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
  const cwd = sanitizeBannerField(shortenHomePath(options.cwd));
  const mascot = shouldRenderTuiMascot(options) && options.terminalWidth >= 54;
  const details = ['ORION CODE | 猎户座', `v${version} · ${cwd}`, '/ commands · ? shortcuts'];
  if (!mascot) return details;
  const sprite = pixelHunterSprite('ready');
  return sprite.map((line, index) => `${line}  ${details[index] ?? ''}`);
}

function sanitizeBannerField(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

/** Keep the brand character optional and textual in accessibility/fallback modes. */
export function shouldRenderTuiMascot(options: TuiMascotVisibilityOptions): boolean {
  return options.mascot === true && !options.suppressColor && options.theme !== 'classic';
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
