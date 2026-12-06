import {
  useCallback,
  useEffect,
  useId,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import type {
  FilePickerRpcRequest,
  FilePickerRpcResponse,
} from "@self-evolving/vibe-os-shared";
import { validateFilename } from "./file-store.js";
import type { VibeFileEntry, VibeFileStore } from "./types.js";

export interface FilePickerModalProps {
  request: FilePickerRpcRequest;
  store: VibeFileStore;
  onRespond: (response: FilePickerRpcResponse) => void;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as Promise<T>).then === "function"
  );
}

const STYLES: Record<string, CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 10000,
    backgroundColor: "rgba(0, 0, 0, 0.35)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "Tahoma, 'Segoe UI', Arial, sans-serif",
    fontSize: "12px",
    color: "#111111",
  },
  dialog: {
    width: "460px",
    maxWidth: "calc(100vw - 32px)",
    backgroundColor: "#ece9d8",
    border: "2px solid #0054e3",
    borderRadius: "6px 6px 2px 2px",
    boxShadow: "0 10px 28px rgba(0, 0, 0, 0.4)",
    overflow: "hidden",
  },
  titlebar: {
    background:
      "linear-gradient(180deg, #0a58ca 0%, #245edb 14%, #3c81f3 88%, #1941a5 100%)",
    color: "#ffffff",
    padding: "6px 8px 6px 10px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    fontWeight: 700,
    fontSize: "13px",
    userSelect: "none",
  },
  closeButton: {
    width: "21px",
    height: "21px",
    border: "1px solid #ffffff",
    borderRadius: "3px",
    background: "linear-gradient(180deg, #e9755a 0%, #c83e21 100%)",
    color: "#ffffff",
    fontWeight: 700,
    fontSize: "13px",
    lineHeight: "17px",
    cursor: "pointer",
    padding: 0,
  },
  body: {
    padding: "12px 14px 14px",
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  prompt: {
    margin: 0,
    color: "#1f2937",
    lineHeight: 1.4,
  },
  sectionLabel: {
    fontWeight: 600,
    marginBottom: "4px",
    display: "block",
  },
  fileList: {
    backgroundColor: "#ffffff",
    border: "1px solid #7f9db9",
    minHeight: "96px",
    maxHeight: "160px",
    overflowY: "auto",
    padding: "2px",
  },
  emptyList: {
    padding: "12px 8px",
    color: "#6b7280",
    fontStyle: "italic",
  },
  fileRow: {
    width: "100%",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "4px 6px",
    border: "none",
    backgroundColor: "transparent",
    color: "#111111",
    textAlign: "left",
    cursor: "pointer",
    fontFamily: "inherit",
    fontSize: "12px",
  },
  fileRowSelected: {
    backgroundColor: "#316ac5",
    color: "#ffffff",
  },
  previewBox: {
    margin: 0,
    padding: "8px",
    backgroundColor: "#ffffff",
    border: "1px solid #7f9db9",
    maxHeight: "110px",
    overflow: "auto",
    fontFamily: "Consolas, 'Courier New', monospace",
    fontSize: "11px",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  inputRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  input: {
    flex: 1,
    padding: "4px 6px",
    border: "1px solid #7f9db9",
    backgroundColor: "#ffffff",
    fontFamily: "inherit",
    fontSize: "12px",
    color: "#111111",
  },
  errorAlert: {
    padding: "6px 8px",
    backgroundColor: "#fef2f2",
    border: "1px solid #dc2626",
    color: "#991b1b",
    borderRadius: "2px",
    fontSize: "12px",
  },
  footer: {
    display: "flex",
    justifyContent: "flex-end",
    gap: "8px",
    marginTop: "4px",
  },
  button: {
    minWidth: "76px",
    padding: "5px 14px",
    background: "linear-gradient(180deg, #ffffff 0%, #e7e4d6 100%)",
    border: "1px solid #003c74",
    borderRadius: "3px",
    color: "#111111",
    fontFamily: "inherit",
    fontSize: "12px",
    cursor: "pointer",
  },
  primaryButton: {
    fontWeight: 600,
    boxShadow: "inset 0 0 0 1px #8ab0e6",
  },
};

export function FilePickerModal({
  request,
  store,
  onRespond,
}: FilePickerModalProps) {
  const isSave = request.kind === "save_file";
  const dialogTitle = isSave ? "Save File" : "Open File";
  const inputId = useId();

  const [filename, setFilename] = useState<string>(
    () => request.suggestedFilename ?? ""
  );
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<VibeFileEntry[]>(() => {
    const initial = store.listFiles();
    return isPromiseLike(initial) ? [] : initial;
  });

  useEffect(() => {
    setFilename(request.suggestedFilename ?? "");
    setError(null);

    let cancelled = false;
    const result = store.listFiles();
    if (isPromiseLike(result)) {
      void result.then((loaded) => {
        if (!cancelled) {
          setFiles(loaded);
        }
      });
    } else {
      setFiles(result);
    }

    return () => {
      cancelled = true;
    };
  }, [request.rpcId, request.suggestedFilename, store]);

  const handleCancel = useCallback(() => {
    onRespond({
      rpcId: request.rpcId,
      windowId: request.windowId,
      status: "cancelled",
    });
  }, [onRespond, request.rpcId, request.windowId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleCancel();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [handleCancel]);

  const handleSelectFile = (entry: VibeFileEntry) => {
    setFilename(entry.filename);
    setError(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const validation = validateFilename(filename);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }

    setError(null);
    const normalized = validation.normalized;

    if (isSave) {
      const contentToSave = request.content ?? "";
      try {
        const result = store.writeFile(normalized, contentToSave);
        if (isPromiseLike(result)) {
          void result.then(
            (saved) => {
              onRespond({
                rpcId: request.rpcId,
                windowId: request.windowId,
                status: "ok",
                filename: saved.filename,
              });
            },
            (err: unknown) => {
              setError(
                err instanceof Error ? err.message : "Failed to save file."
              );
            }
          );
        } else {
          onRespond({
            rpcId: request.rpcId,
            windowId: request.windowId,
            status: "ok",
            filename: result.filename,
          });
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "Failed to save file.");
      }
      return;
    }

    try {
      const result = store.readFile(normalized);
      const finalizeRead = (entry: VibeFileEntry | null) => {
        if (!entry) {
          setError(`File "${normalized}" not found.`);
          return;
        }
        onRespond({
          rpcId: request.rpcId,
          windowId: request.windowId,
          status: "ok",
          filename: entry.filename,
          content: entry.content,
        });
      };

      if (isPromiseLike(result)) {
        void result.then(finalizeRead, (err: unknown) => {
          setError(err instanceof Error ? err.message : "Failed to open file.");
        });
      } else {
        finalizeRead(result);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to open file.");
    }
  };

  return (
    <div style={STYLES.backdrop}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={dialogTitle}
        style={STYLES.dialog}
      >
        <div style={STYLES.titlebar}>
          <span>{dialogTitle}</span>
          <button
            type="button"
            aria-label="Close"
            onClick={handleCancel}
            style={STYLES.closeButton}
          >
            ×
          </button>
        </div>

        <form onSubmit={handleSubmit} style={STYLES.body} noValidate>
          {request.prompt ? <p style={STYLES.prompt}>{request.prompt}</p> : null}

          <div>
            <span style={STYLES.sectionLabel}>Existing files:</span>
            <div
              role="listbox"
              aria-label="Existing files"
              style={STYLES.fileList}
            >
              {files.length === 0 ? (
                <div style={STYLES.emptyList}>No saved files yet.</div>
              ) : (
                files.map((entry) => {
                  const selected = filename.trim() === entry.filename;
                  return (
                    <button
                      key={entry.filename}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => handleSelectFile(entry)}
                      style={{
                        ...STYLES.fileRow,
                        ...(selected ? STYLES.fileRowSelected : {}),
                      }}
                    >
                      <span>{entry.filename}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {isSave ? (
            <div>
              <span style={STYLES.sectionLabel}>Content preview:</span>
              <pre data-testid="file-picker-preview" style={STYLES.previewBox}>
                {request.content ?? ""}
              </pre>
            </div>
          ) : null}

          <div style={STYLES.inputRow}>
            <label htmlFor={inputId}>File name:</label>
            <input
              id={inputId}
              type="text"
              value={filename}
              onChange={(event) => {
                setFilename(event.target.value);
                if (error) {
                  setError(null);
                }
              }}
              placeholder="e.g. notes.txt"
              autoFocus
              style={STYLES.input}
            />
          </div>

          {error ? (
            <div role="alert" style={STYLES.errorAlert}>
              {error}
            </div>
          ) : null}

          <div style={STYLES.footer}>
            <button
              type="submit"
              style={{ ...STYLES.button, ...STYLES.primaryButton }}
            >
              {isSave ? "Save" : "Open"}
            </button>
            <button
              type="button"
              onClick={handleCancel}
              style={STYLES.button}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
