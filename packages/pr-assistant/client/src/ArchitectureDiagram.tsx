import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import ELK, {
  type ElkEdgeSection,
  type ElkExtendedEdge,
  type ElkNode,
} from "elkjs/lib/elk.bundled.js";
import type {
  DiagramEdge,
  DiagramNode,
  DiagramState,
} from "@self-evolving/pr-assistant-shared";

export interface ArchitectureDiagramProps {
  diagram: DiagramState;
  layoutFn?: (graph: ElkNode) => Promise<ElkNode>;
}

type Selection =
  | { kind: "node"; id: string }
  | { kind: "edge"; id: string }
  | null;

const COMPOUND_PADDING = "[top=36,left=12,bottom=12,right=12]";
const DEFAULT_LEAF_WIDTH = 160;
const DEFAULT_LEAF_HEIGHT = 48;

const defaultElk = new ELK();
const defaultLayoutFn = (graph: ElkNode): Promise<ElkNode> =>
  defaultElk.layout(graph);

function toElkNode(node: DiagramNode): ElkNode {
  const hasChildren = Boolean(node.children && node.children.length > 0);
  if (hasChildren && node.children) {
    return {
      id: node.id,
      layoutOptions: {
        "elk.padding": COMPOUND_PADDING,
      },
      children: node.children.map(toElkNode),
    };
  }
  return {
    id: node.id,
    width: node.width ?? DEFAULT_LEAF_WIDTH,
    height: node.height ?? DEFAULT_LEAF_HEIGHT,
  };
}

export function buildElkGraph(diagram: DiagramState): ElkNode {
  const edges: ElkExtendedEdge[] = diagram.edges.map((edge) => ({
    id: edge.id,
    sources: [edge.source],
    targets: [edge.target],
    ...(edge.label
      ? {
          labels: [
            {
              text: edge.label,
              width: Math.max(48, edge.label.length * 7 + 12),
              height: 16,
            },
          ],
        }
      : {}),
  }));

  return {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.spacing.nodeNode": "28",
      "elk.layered.spacing.nodeNodeBetweenLayers": "40",
    },
    children: diagram.nodes.map(toElkNode),
    edges,
  };
}

function indexDiagramNodes(
  nodes: DiagramNode[],
  map: Map<string, DiagramNode>
): void {
  for (const node of nodes) {
    map.set(node.id, node);
    if (node.children && node.children.length > 0) {
      indexDiagramNodes(node.children, map);
    }
  }
}

function sectionToSvgPath(
  section: ElkEdgeSection,
  offsetX: number,
  offsetY: number
): string {
  const points = [
    section.startPoint,
    ...(section.bendPoints ?? []),
    section.endPoint,
  ];
  return points
    .map(
      (pt, idx) =>
        `${idx === 0 ? "M" : "L"} ${pt.x + offsetX} ${pt.y + offsetY}`
    )
    .join(" ");
}

function sectionMidpoint(
  section: ElkEdgeSection,
  offsetX: number,
  offsetY: number
): { x: number; y: number } {
  const points = [
    section.startPoint,
    ...(section.bendPoints ?? []),
    section.endPoint,
  ];
  const midIdx = Math.floor(points.length / 2);
  const p1 = points[Math.max(0, midIdx - 1)] ?? section.startPoint;
  const p2 = points[midIdx] ?? section.endPoint;
  return {
    x: (p1.x + p2.x) / 2 + offsetX,
    y: (p1.y + p2.y) / 2 + offsetY,
  };
}

interface PositionedEdge {
  elkEdge: ElkExtendedEdge;
  offsetX: number;
  offsetY: number;
}

function collectEdges(
  node: ElkNode,
  offsetX: number,
  offsetY: number,
  out: PositionedEdge[]
): void {
  if (node.edges) {
    for (const elkEdge of node.edges) {
      out.push({ elkEdge, offsetX, offsetY });
    }
  }
  if (node.children) {
    for (const child of node.children) {
      collectEdges(
        child,
        offsetX + (child.x ?? 0),
        offsetY + (child.y ?? 0),
        out
      );
    }
  }
}

const STATUS_COLORS: Record<
  NonNullable<DiagramNode["status"]>,
  { fill: string; stroke: string; badge: string }
> = {
  added: { fill: "#ecfdf5", stroke: "#10b981", badge: "#047857" },
  modified: { fill: "#eff6ff", stroke: "#3b82f6", badge: "#1d4ed8" },
  removed: { fill: "#fef2f2", stroke: "#ef4444", badge: "#b91c1c" },
  unchanged: { fill: "#ffffff", stroke: "#94a3b8", badge: "#475569" },
};

const zoomButtonStyle: CSSProperties = {
  padding: "4px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

export function ArchitectureDiagram({
  diagram,
  layoutFn = defaultLayoutFn,
}: ArchitectureDiagramProps) {
  const [layoutResult, setLayoutResult] = useState<ElkNode | null>(null);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [zoom, setZoom] = useState(1);

  const { nodeMap, edgeMap } = useMemo(() => {
    const nMap = new Map<string, DiagramNode>();
    indexDiagramNodes(diagram.nodes, nMap);
    const eMap = new Map<string, DiagramEdge>();
    for (const edge of diagram.edges) {
      eMap.set(edge.id, edge);
    }
    return { nodeMap: nMap, edgeMap: eMap };
  }, [diagram]);

  // Selection reconciliation: clear selection if the selected ID disappears
  useEffect(() => {
    setSelection((prev) => {
      if (!prev) return null;
      if (prev.kind === "node") {
        return nodeMap.has(prev.id) ? prev : null;
      }
      return edgeMap.has(prev.id) ? prev : null;
    });
  }, [nodeMap, edgeMap]);

  // Async ELK layout with cancellation guard (FE-1)
  useEffect(() => {
    let cancelled = false;
    const graph = buildElkGraph(diagram);

    layoutFn(graph)
      .then((laidOut) => {
        if (!cancelled) {
          setLayoutResult(laidOut);
          setLayoutError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLayoutError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [diagram, layoutFn]);

  const positionedEdges = useMemo(() => {
    if (!layoutResult) return [];
    const out: PositionedEdge[] = [];
    collectEdges(layoutResult, 0, 0, out);
    return out;
  }, [layoutResult]);

  const renderElkNode = (elkNode: ElkNode) => {
    const meta = nodeMap.get(elkNode.id);
    const isCompound = Boolean(elkNode.children && elkNode.children.length > 0);
    const isSelected =
      selection?.kind === "node" && selection.id === elkNode.id;

    const statusStyle = meta?.status
      ? STATUS_COLORS[meta.status]
      : isCompound
        ? { fill: "#f8fafc", stroke: "#64748b", badge: "#334155" }
        : STATUS_COLORS.unchanged;

    const x = elkNode.x ?? 0;
    const y = elkNode.y ?? 0;
    const width = elkNode.width ?? DEFAULT_LEAF_WIDTH;
    const height = elkNode.height ?? DEFAULT_LEAF_HEIGHT;

    const handleNodeClick = (e: MouseEvent<SVGGElement>) => {
      e.stopPropagation();
      setSelection({ kind: "node", id: elkNode.id });
    };

    return (
      <g
        key={elkNode.id}
        data-testid={`diagram-node-${elkNode.id}`}
        transform={`translate(${x}, ${y})`}
        onClick={handleNodeClick}
        style={{ cursor: "pointer" }}
      >
        <rect
          width={width}
          height={height}
          rx={8}
          ry={8}
          fill={statusStyle.fill}
          stroke={isSelected ? "#2563eb" : statusStyle.stroke}
          strokeWidth={isSelected ? 2.5 : isCompound ? 1.5 : 1.25}
          strokeDasharray={isCompound ? "4 2" : undefined}
        />
        <text
          x={isCompound ? 12 : width / 2}
          y={isCompound ? 22 : height / 2 + 4}
          textAnchor={isCompound ? "start" : "middle"}
          fontSize={isCompound ? 12 : 13}
          fontWeight={isCompound ? 700 : 600}
          fill="#0f172a"
          style={{ pointerEvents: "none", userSelect: "none" }}
        >
          {meta?.label ?? elkNode.id}
        </text>
        {elkNode.children?.map(renderElkNode)}
      </g>
    );
  };

  const selectedNode =
    selection?.kind === "node" ? nodeMap.get(selection.id) ?? null : null;
  const selectedEdge =
    selection?.kind === "edge" ? edgeMap.get(selection.id) ?? null : null;

  const rawWidth = Math.max(320, (layoutResult?.width ?? 320) + 40);
  const rawHeight = Math.max(240, (layoutResult?.height ?? 240) + 40);

  return (
    <section
      aria-label="Architecture Diagram"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "#f8fafc",
        overflow: "hidden",
        position: "relative",
      }}
    >
      <div
        style={{
          padding: "10px 16px",
          borderBottom: "1px solid #e2e8f0",
          background: "#ffffff",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: "14px",
              fontWeight: 600,
              color: "#0f172a",
            }}
          >
            {diagram.title}
          </h2>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <button
            type="button"
            style={zoomButtonStyle}
            onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.15).toFixed(2))))}
          >
            −
          </button>
          <span
            style={{
              fontSize: "12px",
              color: "#475569",
              minWidth: "42px",
              textAlign: "center",
            }}
          >
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            style={zoomButtonStyle}
            onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
          >
            +
          </button>
          <button
            type="button"
            style={zoomButtonStyle}
            onClick={() => setZoom(1)}
          >
            Reset
          </button>
        </div>
      </div>

      {layoutError ? (
        <div
          role="alert"
          style={{
            padding: "12px 16px",
            background: "#fef2f2",
            color: "#991b1b",
            fontSize: "13px",
            borderBottom: "1px solid #fecaca",
          }}
        >
          Diagram layout failed: {layoutError}
        </div>
      ) : null}

      <div
        style={{
          flex: 1,
          overflow: "auto",
          padding: "16px",
          position: "relative",
        }}
        onClick={() => setSelection(null)}
      >
        {diagram.nodes.length === 0 ? (
          <div
            data-testid="diagram-empty"
            style={{
              padding: "48px 16px",
              textAlign: "center",
              color: "#64748b",
              fontSize: "13px",
            }}
          >
            No architecture nodes yet.
          </div>
        ) : layoutResult ? (
          <svg
            data-testid="diagram-svg"
            width={rawWidth * zoom}
            height={rawHeight * zoom}
            viewBox={`-20 -20 ${rawWidth} ${rawHeight}`}
            style={{
              display: "block",
              background: "#ffffff",
              borderRadius: "10px",
              border: "1px solid #e2e8f0",
            }}
          >
            <defs>
              <marker
                id="arrowhead"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569" />
              </marker>
            </defs>

            {/* Render recursive nested nodes */}
            <g data-testid="diagram-nodes">
              {layoutResult.children?.map(renderElkNode)}
            </g>

            {/* Render edges using explicit edge.sections + 12px click hit-targets */}
            <g data-testid="diagram-edges">
              {positionedEdges.map(({ elkEdge, offsetX, offsetY }) => {
                const edgeMeta = edgeMap.get(elkEdge.id);
                const isSelected =
                  selection?.kind === "edge" && selection.id === elkEdge.id;
                const sections = elkEdge.sections ?? [];
                const firstSection = sections[0];
                const elkLabel = elkEdge.labels?.[0];

                const labelPos =
                  elkLabel &&
                  typeof elkLabel.x === "number" &&
                  typeof elkLabel.y === "number"
                    ? {
                        x: elkLabel.x + offsetX + (elkLabel.width ?? 0) / 2,
                        y: elkLabel.y + offsetY + (elkLabel.height ?? 14) / 2 + 4,
                      }
                    : firstSection
                      ? sectionMidpoint(firstSection, offsetX, offsetY)
                      : null;

                const handleEdgeClick = (e: MouseEvent<SVGPathElement>) => {
                  e.stopPropagation();
                  setSelection({ kind: "edge", id: elkEdge.id });
                };

                return (
                  <g key={elkEdge.id} data-testid={`diagram-edge-${elkEdge.id}`}>
                    {sections.map((section, idx) => {
                      const d = sectionToSvgPath(section, offsetX, offsetY);
                      const isPrimary = idx === 0;
                      return (
                        <g key={section.id ?? `${elkEdge.id}-sec-${idx}`}>
                          <path
                            data-testid={
                              isPrimary
                                ? `edge-path-${elkEdge.id}`
                                : `edge-path-${elkEdge.id}-${idx}`
                            }
                            d={d}
                            fill="none"
                            stroke={isSelected ? "#2563eb" : "#475569"}
                            strokeWidth={isSelected ? 2.5 : 1.5}
                            markerEnd="url(#arrowhead)"
                          />
                          <path
                            data-testid={
                              isPrimary
                                ? `edge-hit-${elkEdge.id}`
                                : `edge-hit-${elkEdge.id}-${idx}`
                            }
                            d={d}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={12}
                            style={{ cursor: "pointer" }}
                            onClick={handleEdgeClick}
                          />
                        </g>
                      );
                    })}
                    {edgeMeta?.label && labelPos ? (
                      <text
                        data-testid={`edge-label-${elkEdge.id}`}
                        x={labelPos.x}
                        y={labelPos.y}
                        textAnchor="middle"
                        fontSize={11}
                        fontWeight={500}
                        fill={isSelected ? "#1d4ed8" : "#334155"}
                        style={{ pointerEvents: "none", userSelect: "none" }}
                      >
                        {edgeMeta.label}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </g>
          </svg>
        ) : (
          <div
            style={{
              padding: "32px",
              fontSize: "13px",
              color: "#64748b",
            }}
          >
            Computing layout...
          </div>
        )}
      </div>

      {selectedNode || selectedEdge ? (
        <div
          data-testid="diagram-inspector"
          style={{
            borderTop: "1px solid #cbd5e1",
            background: "#ffffff",
            padding: "12px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  textTransform: "uppercase",
                  color: "#2563eb",
                }}
              >
                {selectedNode ? "Node" : "Edge"}
              </span>
              <strong style={{ fontSize: "14px", color: "#0f172a" }}>
                {selectedNode
                  ? selectedNode.label
                  : selectedEdge?.label ?? selectedEdge?.id}
              </strong>
              {selectedNode?.status ? (
                <span
                  style={{
                    fontSize: "11px",
                    padding: "1px 6px",
                    borderRadius: "9999px",
                    background: "#f1f5f9",
                    color: "#334155",
                  }}
                >
                  {selectedNode.status}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setSelection(null)}
              style={{
                border: "none",
                background: "transparent",
                color: "#64748b",
                cursor: "pointer",
                fontSize: "12px",
              }}
            >
              Close
            </button>
          </div>

          {selectedNode?.description ? (
            <p style={{ margin: 0, fontSize: "13px", color: "#334155" }}>
              {selectedNode.description}
            </p>
          ) : null}

          {selectedNode?.filePath ? (
            <code
              style={{
                fontSize: "12px",
                color: "#0f172a",
                background: "#f1f5f9",
                padding: "3px 6px",
                borderRadius: "4px",
                alignSelf: "flex-start",
              }}
            >
              {selectedNode.filePath}
            </code>
          ) : null}

          {selectedEdge ? (
            <>
              <div style={{ fontSize: "12px", color: "#64748b" }}>
                {selectedEdge.source} → {selectedEdge.target}
              </div>
              {selectedEdge.description ? (
                <p style={{ margin: 0, fontSize: "13px", color: "#334155" }}>
                  {selectedEdge.description}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
