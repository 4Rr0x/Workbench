/**
 * The bridge the desktop shell exposes to the page as `window.workbench` (see
 * `packages/desktop/preload.cjs`). The global keeps its historical name.
 */

export interface SpellCheckDictionaryStatusEntry {
  status: 'ready' | 'downloading' | 'failed' | 'unsupported' | 'pending';
  failedPartitions?: string[];
}

export interface DesktopBridgeEvent {
  type: string;
  actionId?: string;
  id?: string;
  profileId?: string;
  sourceTabId?: string;
  url?: string;
  token?: string;
  port?: string;
  message?: string;
  direction?: number;
  filename?: string;
  percent?: number | null;
  linkURL?: string;
  pageURL?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  selection?: boolean;
  selectionText?: string;
  isEditable?: boolean;
  misspelledWord?: string;
  dictionarySuggestions?: string[];
  language?: string;
  status?: string;
  enabled?: boolean;
  languages?: string[];
  statuses?: Record<string, SpellCheckDictionaryStatusEntry>;
  ok?: boolean;
  failedPartitions?: string[];
  matches?: number;
  activeMatchOrdinal?: number;
  requestId?: number;
  searchId?: number;
  searchText?: string;
  x?: number;
  y?: number;
  zoomFactor?: number;
  percentage?: number;
}

export interface DesktopBridge {
  command: (command: unknown) => Promise<unknown>;
  subscribe: (callback: (state: DesktopBridgeEvent) => void) => () => void;
}

declare global {
  interface Window {
    workbench?: DesktopBridge;
  }
}
