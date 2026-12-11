/** The aurora behind every page: colour fields, a fading grid and grain. Decorative only. */
export function Backdrop() {
  return (
    <div className="backdrop" aria-hidden>
      <span className="blob blob-1" />
      <span className="blob blob-2" />
      <span className="blob blob-3" />
      <span className="grid" />
      <span className="grain" />
    </div>
  );
}
