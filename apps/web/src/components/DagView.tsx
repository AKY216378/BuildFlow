import { useEffect, useMemo, useRef, useState } from 'react';
import { AGENT_LABELS, computeRanks, DEPENDENCY_SATISFIED_STATUSES, type AgentType, type TaskStatus } from '@buildflow/shared';
import { useNow } from '../api/useRun';
import { STATUS_LABEL } from '../lib/format';

export interface DagNodeView {
  key: string;
  name: string;
  agentType: AgentType;
  dependsOn: string[];
  requiresApproval: boolean;
  status?: TaskStatus;
  attempt?: number;
  maxAttempts?: number;
  revision?: number;
  nextRetryAt?: string | null;
  outputSource?: 'agent' | 'human' | null;
}

const NODE_W = 184;
const NODE_H = 74;
const GAP_X = 52;
const GAP_Y = 18;
const PAD = 16;
const MIN_SCALE = 0.55;

/** Scale factor that fits `contentWidth` into the observed container width (never upscales). */
function useFitScale(contentWidth: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setAvailable(entry!.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const scale = available ? Math.max(MIN_SCALE, Math.min(1, available / contentWidth)) : 1;
  return { ref, scale };
}

/**
 * Layered DAG layout: column = longest dependency chain to the node (computeRanks), rows in
 * plan order, columns vertically centred. Edges are cubic Béziers drawn in SVG underneath
 * absolutely positioned node cards.
 */
export function DagView({
  nodes,
  selectedKey,
  onSelect,
  highlightKeys,
}: {
  nodes: DagNodeView[];
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
  highlightKeys?: ReadonlySet<string>;
}) {
  const layout = useMemo(() => {
    const ranks = computeRanks(nodes);
    const columns: DagNodeView[][] = [];
    for (const node of nodes) {
      const rank = ranks.get(node.key) ?? 0;
      (columns[rank] ??= []).push(node);
    }
    const maxRows = Math.max(1, ...columns.map((c) => c?.length ?? 0));
    const positions = new Map<string, { x: number; y: number }>();
    columns.forEach((column, rank) => {
      const offset = ((maxRows - column.length) * (NODE_H + GAP_Y)) / 2;
      column.forEach((node, row) => {
        positions.set(node.key, { x: PAD + rank * (NODE_W + GAP_X), y: PAD + offset + row * (NODE_H + GAP_Y) });
      });
    });
    const width = PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * GAP_X;
    const height = PAD * 2 + maxRows * NODE_H + (maxRows - 1) * GAP_Y;
    return { positions, width, height };
  }, [nodes]);

  const statusByKey = new Map(nodes.map((n) => [n.key, n.status]));
  const now = useNow(nodes.some((n) => n.status === 'RETRY_WAIT'));
  const { ref, scale } = useFitScale(layout.width);

  return (
    <div className="dag-scroll" ref={ref}>
      {/* The sizer reserves the scaled footprint; the canvas itself is laid out at 1:1 and transformed. */}
      <div className="dag-sizer" style={{ width: layout.width * scale, height: layout.height * scale }}>
        <div className="dag-canvas" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
          <svg className="dag-edges" width={layout.width} height={layout.height} aria-hidden>
            <defs>
              <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" className="dag-arrow" />
              </marker>
            </defs>
            {nodes.flatMap((node) =>
              node.dependsOn.map((dep) => {
                const from = layout.positions.get(dep);
                const to = layout.positions.get(node.key);
                if (!from || !to) return null;
                const x1 = from.x + NODE_W;
                const y1 = from.y + NODE_H / 2;
                const x2 = to.x - 2;
                const y2 = to.y + NODE_H / 2;
                const dx = Math.max(30, (x2 - x1) / 2);
                const depStatus = statusByKey.get(dep);
                const satisfied = depStatus !== undefined && DEPENDENCY_SATISFIED_STATUSES.includes(depStatus);
                const active = node.status === 'RUNNING';
                const cls = ['dag-edge', satisfied ? 'edge-done' : '', active ? 'edge-active' : ''].join(' ');
                return (
                  <path
                    key={`${dep}->${node.key}`}
                    d={`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`}
                    className={cls}
                    markerEnd="url(#arrow)"
                  />
                );
              }),
            )}
          </svg>
          {nodes.map((node) => {
            const pos = layout.positions.get(node.key)!;
            const status = node.status;
            const retryIn =
              status === 'RETRY_WAIT' && node.nextRetryAt ? Math.max(0, Math.ceil((Date.parse(node.nextRetryAt) - now) / 1000)) : null;
            const highlighted = highlightKeys?.has(node.key);
            return (
              <button
                type="button"
                key={node.key}
                className={[
                  'dag-node',
                  status ? `node-${status.toLowerCase()}` : 'node-planned',
                  selectedKey === node.key ? 'selected' : '',
                  highlighted ? 'highlighted' : '',
                ].join(' ')}
                style={{ left: pos.x, top: pos.y, width: NODE_W, height: NODE_H }}
                onClick={() => onSelect?.(node.key)}
                title={`${node.name} (${node.key})`}
              >
                <span className="node-agent">
                  {AGENT_LABELS[node.agentType]}
                  {node.requiresApproval && (
                    <span className="node-gate" title="Human approval gate">
                      ⛨ gate
                    </span>
                  )}
                </span>
                <span className="node-name">{node.name}</span>
                <span className="node-meta">
                  {status ? (
                    <>
                      <span className="node-status">{STATUS_LABEL[status]}</span>
                      {retryIn !== null && <span>in {retryIn}s</span>}
                      {node.attempt !== undefined && node.attempt > 0 && (
                        <span className="node-attempt">
                          try {node.attempt}/{node.maxAttempts}
                        </span>
                      )}
                      {node.revision ? <span>rev {node.revision}</span> : null}
                      {node.outputSource === 'human' && <span className="node-human">human</span>}
                    </>
                  ) : (
                    <span className="node-key">{node.key}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
