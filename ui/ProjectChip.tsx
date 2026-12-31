// The project's name over the page list. With a list of projects to go to, it is the link to that list.
import { Home } from "./icons";

export function ProjectChip({ project, title, live, home }: { project: string; title: string; live: boolean; home?: string | null }) {
  const inside = (
    <>
      <span className="bd-chip-name" title={project}>
        {project}
      </span>
      <span className="bd-chip-slot">
        <span className={`bd-dot${live ? " live" : ""}`} />
        {home && (
          <span className="bd-chip-ico">
            <Home size={14} variant="outline" />
          </span>
        )}
      </span>
    </>
  );
  if (!home)
    return (
      <div className="bd-chip bd-panel" title={title}>
        {inside}
      </div>
    );
  return (
    <a className="bd-chip bd-panel" href={home} title={`All projects · ${title}`}>
      {inside}
    </a>
  );
}
