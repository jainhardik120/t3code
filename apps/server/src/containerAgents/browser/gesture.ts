export interface Point {
  readonly x: number;
  readonly y: number;
}
export const ANCHORS = ["center", "top", "bottom", "left", "right"] as const;
export type Anchor = (typeof ANCHORS)[number];

export const FRAME_MS = 1_000 / 60;
/** How often a held pointer reports again, as a browser keeps sending `dragover` to a still drag. */
export const REST_MS = 50;
const GLIDE_MIN_MS = 250;
const GLIDE_MAX_MS = 1_200;
const GLIDE_MS_PER_PX = 0.6;

/** The center of a box, or a quarter in from one edge: the half a person aims at to drop beside it. */
export function anchorPoint(
  box: Point & { readonly width: number; readonly height: number },
  anchor: Anchor,
): Point {
  const along = { left: 0.25, right: 0.75 }[anchor as string] ?? 0.5;
  const down = { top: 0.25, bottom: 0.75 }[anchor as string] ?? 0.5;
  return { x: box.x + box.width * along, y: box.y + box.height * down };
}

/** Points one screen frame apart, easing in and out, ending exactly on `end`. */
export function glide(start: Point, end: Point): ReadonlyArray<Point> {
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  const duration = Math.min(GLIDE_MAX_MS, Math.max(GLIDE_MIN_MS, distance * GLIDE_MS_PER_PX));
  const steps = Math.max(2, Math.round(duration / FRAME_MS));
  return Array.from({ length: steps }, (_, index) => {
    const t = (index + 1) / steps;
    const eased = t * t * (3 - 2 * t);
    return { x: start.x + (end.x - start.x) * eased, y: start.y + (end.y - start.y) * eased };
  });
}

// The rest must not wiggle: a pixel across a child's edge makes Chromium send enter and leave
// instead of `dragover`, which no still hand would cause.
export const rest = (point: Point, holdMs: number): ReadonlyArray<Point> =>
  Array.from({ length: Math.floor(holdMs / REST_MS) }, () => point);
