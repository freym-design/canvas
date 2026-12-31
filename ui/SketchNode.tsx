// A sketch: pen strokes drawn on the empty canvas. Its picture is .board/sketches/<id>.svg,
// which the server draws from the strokes (`sketch/<id>.svg` on the canvas origin; the static
// copy has the same path). A sketch can be moved, resized, removed and commented on (its comments are pins: ui/Pins.tsx).
import { memo, useContext } from "react";
import { NodeResizer, type Node, type NodeProps } from "@xyflow/react";
import type { BoardNode } from "./api";
import { BoardCtx } from "./ctx";
import { SharpSvg, useSharpScale } from "./sharpZoom";

export type SketchNodeType = Node<BoardNode, "sketch">;

function SketchNodeView({ id, data, selected, width, height }: NodeProps<SketchNodeType>) {
  const ctx = useContext(BoardCtx);
  const w = Math.round(width ?? data.w);
  const h = Math.round(height ?? data.h);
  const src = ctx.sketchUrl(id);
  const sharpK = useSharpScale(id, w, h, { enabled: Boolean(src) });
  return (
    <div className={`bd-sketch nokey${selected ? " selected" : ""}${ctx.flash.has(id) ? " flash" : ""}`}>
      <NodeResizer
        isVisible={selected}
        autoScale={false}
        keepAspectRatio
        minWidth={40}
        minHeight={40}
        onResizeStart={() => ctx.resizeStart(id)}
        onResizeEnd={(_e, r) => ctx.resizeEnd(id, r)}
      />
      {src && <SharpSvg url={src} title={data.title} w={w} h={h} k={sharpK} nodeId={id} className="bd-sketch-img" preserveAspectRatio="none" />}
    </div>
  );
}

export const SketchNode = memo(SketchNodeView);
