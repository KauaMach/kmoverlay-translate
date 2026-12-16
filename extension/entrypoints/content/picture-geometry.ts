/** A rectangle in viewport coordinates (CSS pixels). */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where an image shows its picture on screen. */
export interface PictureGeometry {
  /** The content box: the picture is only visible inside it. */
  clip: Box;
  /** Where the whole picture is drawn; larger than `clip` when `object-fit` crops it. */
  picture: Box;
}

const CENTER_PERCENT = 50;
const POSITION_KEYWORDS: Record<string, number> = { left: 0, top: 0, center: CENTER_PERCENT, right: 100, bottom: 100 };

/**
 * Geometry of the picture of an `<img>`: inside its border and padding, and
 * scaled and placed by `object-fit` and `object-position`, as the browser draws it.
 */
export function pictureGeometry(image: HTMLImageElement): PictureGeometry {
  const rect = image.getBoundingClientRect();
  const style = getComputedStyle(image);
  const left = pixels(style.borderLeftWidth) + pixels(style.paddingLeft);
  const top = pixels(style.borderTopWidth) + pixels(style.paddingTop);
  const right = pixels(style.borderRightWidth) + pixels(style.paddingRight);
  const bottom = pixels(style.borderBottomWidth) + pixels(style.paddingBottom);
  const clip = {
    left: rect.left + left,
    top: rect.top + top,
    width: Math.max(0, rect.width - left - right),
    height: Math.max(0, rect.height - top - bottom),
  };
  const natural = { width: image.naturalWidth, height: image.naturalHeight };
  return { clip, picture: pictureBox(clip, natural, style.objectFit, style.objectPosition) };
}

/**
 * The box of a picture of `natural` size drawn in `content` with the given
 * `object-fit` and `object-position` values (the CSS rules for replaced elements).
 */
export function pictureBox(content: Box, natural: { width: number; height: number }, fit: string, position: string): Box {
  if (natural.width <= 0 || natural.height <= 0 || content.width <= 0 || content.height <= 0) {
    return content;
  }
  const contain = Math.min(content.width / natural.width, content.height / natural.height);
  const scales: Record<string, number> = {
    contain,
    cover: Math.max(content.width / natural.width, content.height / natural.height),
    none: 1,
    'scale-down': Math.min(1, contain),
  };
  const scale = scales[fit];
  if (scale === undefined) {
    // `fill` (the default) stretches the picture over the whole box.
    return content;
  }
  const width = natural.width * scale;
  const height = natural.height * scale;
  const [horizontal, vertical] = positionParts(position);
  return {
    left: content.left + offset(horizontal, content.width - width),
    top: content.top + offset(vertical, content.height - height),
    width,
    height,
  };
}

/** The two values of `object-position` (computed: "50% 50%", "0px 10%", maybe keywords). */
function positionParts(position: string): [string, string] {
  const parts = position.trim().split(/\s+/);
  if (parts.length !== 2) {
    // The four-value form ("right 10px bottom 20px") is rare: centered is close enough.
    return ['50%', '50%'];
  }
  return [parts[0] ?? '50%', parts[1] ?? '50%'];
}

/** Offset of the picture inside the box for one value of `object-position`. */
function offset(value: string, freeSpace: number): number {
  const keyword = POSITION_KEYWORDS[value];
  if (keyword !== undefined) {
    return (freeSpace * keyword) / 100;
  }
  if (value.endsWith('%')) {
    return (freeSpace * Number.parseFloat(value)) / 100;
  }
  if (value.endsWith('px')) {
    return Number.parseFloat(value);
  }
  return (freeSpace * CENTER_PERCENT) / 100;
}

function pixels(value: string): number {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}
