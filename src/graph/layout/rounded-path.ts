// Turns the horizontal router's orthogonal waypoints into SVG paths with rounded corners.

/** A point in canvas coordinates. */
export interface Point { x: number; y: number }

/** Rounds bends inside their corners, keeping the card ports and short segments clear. */
export function roundedPath(points: Point[]): string {
  const [start] = points;
  if (!start) return '';

  let path = `M ${start.x} ${start.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const before = points[i - 1];
    const corner = points[i];
    const after = points[i + 1];
    const incoming = Math.abs(corner.x - before.x) + Math.abs(corner.y - before.y);
    const outgoing = Math.abs(after.x - corner.x) + Math.abs(after.y - corner.y);
    const radius = Math.min(9, incoming / 2, outgoing / 2);
    path += ` L ${corner.x + Math.sign(before.x - corner.x) * radius} ${corner.y + Math.sign(before.y - corner.y) * radius}`
      + ` Q ${corner.x} ${corner.y} ${corner.x + Math.sign(after.x - corner.x) * radius} ${corner.y + Math.sign(after.y - corner.y) * radius}`;
  }

  const end = points.at(-1)!;
  return `${path} L ${end.x} ${end.y}`;
}
