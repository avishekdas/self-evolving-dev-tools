import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  VibeServerMessageSchema,
  type VibeClientMessage,
  type VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { Desktop } from "./Desktop.js";
import { FilePickerModal } from "./FilePickerModal.js";
import { LocalStorageFileStore } from "./file-store.js";
import type { DesktopTransport, FilePickerModalSlotProps } from "./types.js";

function resolveWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

export function App() {
  const wsRef = useRef<WebSocket | null>(null);
  const listenersRef = useRef<Set<(msg: VibeServerMessage) => void>>(new Set());
  const fileStore = useMemo(() => new LocalStorageFileStore(), []);

  useEffect(() => {
    const ws = new WebSocket(resolveWsUrl());
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const parsed = VibeServerMessageSchema.safeParse(JSON.parse(ev.data));
        if (parsed.success) {
          for (const listener of [...listenersRef.current]) {
            listener(parsed.data);
          }
        }
      } catch {
        // Ignore malformed frames
      }
    };

    return () => {
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, []);

  const sendMessage = useCallback((msg: VibeClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const transport = useMemo<DesktopTransport>(
    () => ({
      openWindow(input) {
        sendMessage({ type: "open_window", ...input });
      },
      sendUiEvent(event) {
        sendMessage({ type: "ui_event", event });
      },
      closeWindow(windowId) {
        sendMessage({ type: "close_window", windowId });
      },
      sendFilePickerResponse(response) {
        sendMessage({ type: "file_picker_response", response });
      },
      searchCatalog(requestId, query) {
        sendMessage({ type: "catalog_search", requestId, query });
      },
    }),
    [sendMessage]
  );

  const subscribeServerMessages = useCallback(
    (listener: (msg: VibeServerMessage) => void) => {
      listenersRef.current.add(listener);
      return () => {
        listenersRef.current.delete(listener);
      };
    },
    []
  );

  const renderFilePickerModal = useCallback(
    (props: FilePickerModalSlotProps) => (
      <FilePickerModal
        request={props.request}
        store={fileStore}
        onRespond={props.onRespond}
      />
    ),
    [fileStore]
  );

  return (
    <Desktop
      transport={transport}
      subscribeServerMessages={subscribeServerMessages}
      renderFilePickerModal={renderFilePickerModal}
    />
  );
}
