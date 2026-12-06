import { afterEach, describe, expect, it, vi } from "vitest";
import type { ElkNode } from "elkjs/lib/elk.bundled.js";
import type { DiagramState } from "@self-evolving/pr-assistant-shared";
import {
  ArchitectureDiagram,
  buildElkGraph,
} from "../src/ArchitectureDiagram.js";
import {
  cleanup,
  clickElement,
  flushMicrotasks,
  render,
  waitFor,
} from "./test-utils.js";

afterEach(() => {
  cleanup();
});

const nestedDiagram: DiagramState = {
  title: "PR Architecture",
  nodes: [
    {
      id: "pkg-server",
      label: "Server Package",
      description: "Handles WS and AHP sessions",
      filePath: "packages/pr-assistant/server",
      children: [
        {
          id: "ws-hub",
          label: "WS Hub",
          description: "Broadcasts sequenced events",
          filePath: "packages/pr-assistant/server/src/ws-hub.ts",
          status: "modified",
        },
        {
          id: "ahp-router",
          label: "AHP Router",
          description: "Routes JSON-RPC 2.0 channels",
          filePath: "packages/pr-assistant/server/src/ahp-router.ts",
          status: "added",
        },
      ],
    },
    {
      id: "pkg-client",
      label: "Client Package",
      description: "React + ELK frontend",
      filePath: "packages/pr-assistant/client",
    },
  ],
  edges: [
    {
      id: "e1",
      source: "ws-hub",
      target: "pkg-client",
      label: "WS events",
      description: "Sequenced session events over /ws",
    },
  ],
};

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ArchitectureDiagram", () => {
  it("builds ELK graph with layered DOWN, INCLUDE_CHILDREN, and elk.padding on compound parents", () => {
    const graph = buildElkGraph(nestedDiagram);

    expect(graph.layoutOptions?.["elk.algorithm"]).toBe("layered");
    expect(graph.layoutOptions?.["elk.direction"]).toBe("DOWN");
    expect(graph.layoutOptions?.["elk.hierarchyHandling"]).toBe("INCLUDE_CHILDREN");

    const serverNode = graph.children?.find((n) => n.id === "pkg-server");
    const clientNode = graph.children?.find((n) => n.id === "pkg-client");

    expect(serverNode?.layoutOptions?.["elk.padding"]).toBe(
      "[top=36,left=12,bottom=12,right=12]"
    );
    expect(serverNode?.children?.map((c) => c.id)).toEqual(["ws-hub", "ahp-router"]);
    // Leaf node should not have compound padding
    expect(clientNode?.layoutOptions?.["elk.padding"]).toBeUndefined();
  });

  it("renders nested parent + child nodes, edge.sections paths, arrowhead marker, 12px hit-target, and label using real elkjs", async () => {
    const view = render(<ArchitectureDiagram diagram={nestedDiagram} />);

    // Wait for real elkjs layout promise to resolve
    await waitFor(() => {
      expect(view.queryByTestId("diagram-node-ws-hub")).toBeTruthy();
    });

    expect(view.getByTestId("diagram-node-pkg-server")).toBeTruthy();
    expect(view.getByTestId("diagram-node-ws-hub")).toBeTruthy();
    expect(view.getByTestId("diagram-node-ahp-router")).toBeTruthy();
    expect(view.getByTestId("diagram-node-pkg-client")).toBeTruthy();

    // Arrowhead marker in <defs>
    const marker = view.container.querySelector('defs marker#arrowhead');
    expect(marker).toBeTruthy();

    // Edge visible path with arrowhead marker
    const edgePath = view.getByTestId("edge-path-e1");
    expect(edgePath.getAttribute("d")).toMatch(/^M\s/);
    expect(edgePath.getAttribute("marker-end")).toBe("url(#arrowhead)");

    // 12px transparent click hit-target
    const hitTarget = view.getByTestId("edge-hit-e1");
    expect(hitTarget.getAttribute("stroke")).toBe("transparent");
    expect(hitTarget.getAttribute("stroke-width")).toBe("12");

    // Edge label
    expect(view.getByTestId("edge-label-e1").textContent).toBe("WS events");
  });

  it("clicking a child node calls stopPropagation and selects the child (not its parent)", async () => {
    const view = render(<ArchitectureDiagram diagram={nestedDiagram} />);

    await waitFor(() => {
      expect(view.queryByTestId("diagram-node-ws-hub")).toBeTruthy();
    });

    clickElement(view.getByTestId("diagram-node-ws-hub"));

    const inspector = view.getByTestId("diagram-inspector");
    expect(inspector.textContent).toContain("WS Hub");
    expect(inspector.textContent).toContain("Broadcasts sequenced events");
    expect(inspector.textContent).toContain("packages/pr-assistant/server/src/ws-hub.ts");
    expect(inspector.textContent).not.toContain("Handles WS and AHP sessions");
  });

  it("clicking an edge's 12px hit-target selects the edge and shows its inspector details", async () => {
    const view = render(<ArchitectureDiagram diagram={nestedDiagram} />);

    await waitFor(() => {
      expect(view.queryByTestId("edge-hit-e1")).toBeTruthy();
    });

    clickElement(view.getByTestId("edge-hit-e1"));

    const inspector = view.getByTestId("diagram-inspector");
    expect(inspector.textContent).toContain("WS events");
    expect(inspector.textContent).toContain("Sequenced session events over /ws");
  });

  it("reconciles selection when diagram updates and removes the previously selected node", async () => {
    const view = render(<ArchitectureDiagram diagram={nestedDiagram} />);

    await waitFor(() => {
      expect(view.queryByTestId("diagram-node-ws-hub")).toBeTruthy();
    });

    clickElement(view.getByTestId("diagram-node-ws-hub"));
    expect(view.queryByTestId("diagram-inspector")).toBeTruthy();

    // Diagram updates and removes ws-hub
    const updatedDiagram: DiagramState = {
      title: "PR Architecture v2",
      nodes: [
        {
          id: "pkg-client",
          label: "Client Package",
        },
      ],
      edges: [],
    };
    view.rerender(<ArchitectureDiagram diagram={updatedDiagram} />);

    await waitFor(() => {
      expect(view.queryByTestId("diagram-node-ws-hub")).toBeNull();
    });

    expect(view.queryByTestId("diagram-inspector")).toBeNull();
  });

  it("cancellation guard prevents an earlier slower layout from overwriting a newer layout", async () => {
    const firstDeferred = makeDeferred<ElkNode>();
    const secondDeferred = makeDeferred<ElkNode>();
    let callCount = 0;

    const layoutFn = vi.fn((_graph: ElkNode) => {
      callCount += 1;
      return callCount === 1 ? firstDeferred.promise : secondDeferred.promise;
    });

    const diagramA: DiagramState = {
      title: "Diagram A",
      nodes: [{ id: "node-a", label: "Old Node A" }],
      edges: [],
    };
    const diagramB: DiagramState = {
      title: "Diagram B",
      nodes: [{ id: "node-b", label: "New Node B" }],
      edges: [],
    };

    const view = render(
      <ArchitectureDiagram diagram={diagramA} layoutFn={layoutFn} />
    );

    // Trigger newer diagram before first layout resolves
    view.rerender(
      <ArchitectureDiagram diagram={diagramB} layoutFn={layoutFn} />
    );

    // Newer layout resolves FIRST
    secondDeferred.resolve({
      id: "root",
      width: 300,
      height: 120,
      children: [{ id: "node-b", x: 10, y: 10, width: 160, height: 48 }],
      edges: [],
    });
    await flushMicrotasks();

    expect(view.queryByTestId("diagram-node-node-b")).toBeTruthy();

    // Older layout resolves AFTER newer layout -> MUST be ignored!
    firstDeferred.resolve({
      id: "root",
      width: 300,
      height: 120,
      children: [{ id: "node-a", x: 10, y: 10, width: 160, height: 48 }],
      edges: [],
    });
    await flushMicrotasks();

    expect(view.queryByTestId("diagram-node-node-b")).toBeTruthy();
    expect(view.queryByTestId("diagram-node-node-a")).toBeNull();
  });
});
