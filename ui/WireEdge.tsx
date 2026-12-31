// The wire between a settings node and its page. The geometry is copied
// from freym.app's CurvedEdge: a cubic bezier with level
// ends and React Flow's 0.5-curvature control points; the colours are this canvas's light ones.
// While the settings node holds values the page does not have yet, «N changed» rides at t = 0.5.
import { BaseEdge, EdgeLabelRenderer, type Edge, type EdgeProps } from "@xyflow/react";
/** How far a wire goes sideways before it turns. */
const wireBend = (d: number) => (d >= 0 ? d * 0.5 : 0.5 * 25 * Math.sqrt(-d));

export type WireData = { changed?: number; sel?: boolean; old?: boolean };
export type WireEdgeType = Edge<WireData, "wire">;

export function WireEdge(props: EdgeProps<WireEdgeType>) {
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, data } = props;
  const off = wireBend(tx - sx);
  const c1x = sx + off;
  const c2x = tx - off;
  const path = `M ${sx},${sy} C ${c1x},${sy} ${c2x},${ty} ${tx},${ty}`;
  const t = 0.5;
  const u = 1 - t;
  const bx = u * u * u * sx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * tx;
  const by = u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ty + t * t * t * ty;
  const n = data?.changed ?? 0;
  return (
    <>
      <BaseEdge id={props.id} path={path} className={`bd-wire${data?.sel ? " sel" : ""}${data?.old ? " old" : ""}`} />
      {n > 0 && (
        <EdgeLabelRenderer>
          <div className="bd-wire-badge" style={{ transform: `translate(-50%, -50%) translate(${bx}px, ${by}px)` }}>
            {n} changed
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
