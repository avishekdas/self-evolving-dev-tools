import type {
  FilePickerRpcRequest,
  FilePickerRpcResponse,
  VibeServerMessage,
} from "@self-evolving/vibe-os-shared";

export type VibeServerEmitter = (message: VibeServerMessage) => void;

export interface PendingRpcRecord {
  readonly rpcId: string;
  readonly windowId: string;
  readonly toolCallId: string;
  readonly request: FilePickerRpcRequest;
  resolve: (response: FilePickerRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}
