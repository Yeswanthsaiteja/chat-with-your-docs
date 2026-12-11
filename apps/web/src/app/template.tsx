/**
 * A template (unlike a layout) remounts on every navigation, so its entrance
 * animation runs once per page: sign-in → app → settings get a soft transition.
 */
export default function Template({ children }: { children: React.ReactNode }) {
  return <div className="page-enter">{children}</div>;
}
