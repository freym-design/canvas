// Shared brand marks for Claude Code, OpenAI Codex, and Antigravity (Lobe Icons, MIT).
// Rendered as <img> so each SVG's internal <defs> (gradients/masks/filters) stay isolated
// with zero DOM id collisions when multiple tabs, mention rows, or setup cards mount together.
import claudeColor from "./icons/agents/claude-color.svg";
import codexColor from "./icons/agents/codex-color.svg";
import antigravityColor from "./icons/agents/antigravity-color.svg";
import claudeMono from "./icons/agents/claude.svg";
import codexMono from "./icons/agents/codex.svg";
import antigravityMono from "./icons/agents/antigravity.svg";
import type { AgentProviderId } from "./api";

const COLOR_SRC: Record<AgentProviderId, string> = {
  claude: claudeColor,
  codex: codexColor,
  antigravity: antigravityColor,
};

const MONO_SRC: Record<AgentProviderId, string> = {
  claude: claudeMono,
  codex: codexMono,
  antigravity: antigravityMono,
};

export function AgentBrandIcon({
  id,
  size = 16,
  mono = false,
  className = "",
}: {
  id: AgentProviderId;
  size?: number;
  mono?: boolean;
  className?: string;
}) {
  const src = (mono ? MONO_SRC : COLOR_SRC)[id];
  if (!src) return null;
  return (
    <img
      className={`bd-agent-glyph${className ? ` ${className}` : ""}`}
      data-agent={id}
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}
