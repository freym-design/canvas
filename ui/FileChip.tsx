// A file of a task that is no picture: its name and its kind, as high as the small pictures beside it.
// Nothing of the file itself is shown: the server never gives one back to the canvas (src/taskpics.ts).
const size = (bytes: number) => (bytes < 1000 * 1000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`);

export function FileChip({ name, bytes }: { name: string; bytes?: number }) {
  const kind = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toUpperCase() ?? "File";
  return (
    <span className="bd-file" title={name}>
      <b>{name}</b>
      <small>{bytes === undefined ? kind : `${kind} · ${size(bytes)}`}</small>
    </span>
  );
}
