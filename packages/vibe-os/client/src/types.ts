import type {
  CatalogApp,
  DiffOp,
  FilePickerRpcRequest,
  FilePickerRpcResponse,
  PinBinding,
  UiEvent,
} from "@self-evolving/vibe-os-shared";

export interface VibeWindowState {
  windowId: string;
  appName: string;
  icon: string;
  html: string;
  domVersion: number;
  pendingOps: Array<{ targetDomVersion: number; ops: DiffOp[] }>;
  busy: boolean;
  minimized: boolean;
  zIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  pinned?: boolean;
  pinBindings?: PinBinding[];
  serverBacked?: boolean;
  error?: string;
}

export interface VibeFileEntry {
  filename: string;
  content: string;
  updatedAt: string;
}

export interface VibeFileStore {
  listFiles(): Promise<VibeFileEntry[]> | VibeFileEntry[];
  readFile(filename: string): Promise<VibeFileEntry | null> | VibeFileEntry | null;
  writeFile(filename: string, content: string): Promise<VibeFileEntry> | VibeFileEntry;
  deleteFile?(filename: string): Promise<void> | void;
}

export interface AppSurfaceProps {
  windowId: string;
  html: string;
  domVersion: number;
  pendingOps: Array<{ targetDomVersion: number; ops: DiffOp[] }>;
  onAppliedOps?: (upToDomVersion: number) => void;
  onUiEvent: (event: UiEvent) => void;
  onFocus?: () => void;
  isDragging?: boolean;
}

export interface DesktopTransport {
  openWindow(input: { windowId: string; appName: string; appDescription?: string; initialPrompt?: string }): void;
  sendUiEvent(event: UiEvent): void;
  closeWindow(windowId: string): void;
  sendFilePickerResponse(response: FilePickerRpcResponse): void;
  searchCatalog(requestId: string, query: string): void;
}

export interface FilePickerModalSlotProps {
  request: FilePickerRpcRequest;
  onRespond: (response: FilePickerRpcResponse) => void;
}

export type DefaultDesktopApp = CatalogApp;
