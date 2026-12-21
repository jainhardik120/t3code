import sharp from "sharp";

// Frames are compared at quarter resolution, counting pixels that changed clearly. A blinking
// text caret touches only a handful, so it does not count as the screen changing.
const THUMB_SCALE = 4;
const PIXEL_DELTA = 24;
const CHANGED_PIXELS = 12;
const MAX_IMAGE_HEIGHT = 7_000;

interface Thumb {
  readonly width: number;
  readonly height: number;
  readonly pixels: Buffer;
}

/** One picture of the page, stamped with the wall-clock milliseconds it was painted at. */
export interface Frame {
  readonly at: number;
  readonly data: Buffer;
  thumb?: Promise<Thumb>;
}

const makeThumb = async (data: Buffer): Promise<Thumb> => {
  const image = sharp(data);
  const size = await image.metadata();
  const width = Math.max(1, Math.floor((size.width ?? 1) / THUMB_SCALE));
  const height = Math.max(1, Math.floor((size.height ?? 1) / THUMB_SCALE));
  const pixels = await image.greyscale().resize({ width, height, fit: "fill" }).raw().toBuffer();
  return { width, height, pixels };
};

const thumbOf = (frame: Frame) => (frame.thumb ??= makeThumb(frame.data));

export async function differs(left: Frame, right: Frame): Promise<boolean> {
  const [a, b] = await Promise.all([thumbOf(left), thumbOf(right)]);
  if (a.width !== b.width || a.height !== b.height) return true;
  let changed = 0;
  for (let index = 0; index < a.pixels.length; index++) {
    if (Math.abs((a.pixels[index] ?? 0) - (b.pixels[index] ?? 0)) >= PIXEL_DELTA) {
      changed += 1;
      if (changed >= CHANGED_PIXELS) return true;
    }
  }
  return false;
}

/** Frames that differ visibly from the last one kept, starting from `before`. */
export async function changedFrames(
  before: Frame | undefined,
  frames: ReadonlyArray<Frame>,
): Promise<ReadonlyArray<Frame>> {
  const kept: Array<Frame> = [];
  let reference = before;
  for (const frame of frames) {
    if (reference === undefined || (await differs(reference, frame))) {
      kept.push(frame);
      reference = frame;
    }
  }
  return kept;
}

/** At most `limit` items, always keeping the last, and the first when there is room. */
export function pickEvenly<Item>(items: ReadonlyArray<Item>, limit: number): ReadonlyArray<Item> {
  if (limit <= 0) return [];
  if (items.length <= limit) return items;
  if (limit === 1) return items.slice(-1);
  const step = (items.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => items[Math.round(index * step)]!);
}

export const shrinkForModel = async (data: Buffer, width: number): Promise<Buffer> =>
  sharp(data)
    .resize({ width, height: MAX_IMAGE_HEIGHT, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 72 })
    .toBuffer();
