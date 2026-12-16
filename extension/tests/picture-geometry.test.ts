import { describe, expect, it } from 'vitest';
import { pictureBox, pictureGeometry } from '@/entrypoints/content/picture-geometry';

/** A full-screen element showing an 800×1200 page. */
const SCREEN = { left: 0, top: 0, width: 1000, height: 600 };
const PAGE = { width: 800, height: 1200 };

describe('pictureBox', () => {
  it('stretches the picture over the box by default', () => {
    expect(pictureBox(SCREEN, PAGE, 'fill', '50% 50%')).toEqual(SCREEN);
  });

  it('fits the whole picture, centered, with contain', () => {
    expect(pictureBox(SCREEN, PAGE, 'contain', '50% 50%')).toEqual({ left: 300, top: 0, width: 400, height: 600 });
  });

  it('fills the box and crops the picture with cover', () => {
    expect(pictureBox(SCREEN, PAGE, 'cover', '50% 50%')).toEqual({ left: 0, top: -450, width: 1000, height: 1500 });
  });

  it('keeps the natural size with none, and never enlarges with scale-down', () => {
    const large = { left: 0, top: 0, width: 2000, height: 2000 };
    expect(pictureBox(large, PAGE, 'none', '0% 0%')).toEqual({ left: 0, top: 0, width: 800, height: 1200 });
    expect(pictureBox(large, PAGE, 'scale-down', '50% 50%')).toEqual({ left: 600, top: 400, width: 800, height: 1200 });
    expect(pictureBox(SCREEN, PAGE, 'scale-down', '50% 50%')).toEqual({ left: 300, top: 0, width: 400, height: 600 });
  });

  it('places the picture by object-position, in percentages, pixels or keywords', () => {
    expect(pictureBox(SCREEN, PAGE, 'contain', '0% 50%').left).toBe(0);
    expect(pictureBox(SCREEN, PAGE, 'contain', 'right top').left).toBe(600);
    expect(pictureBox(SCREEN, PAGE, 'contain', '20px 0px').left).toBe(20);
  });

  it('keeps the box while the natural size is unknown', () => {
    expect(pictureBox(SCREEN, { width: 0, height: 0 }, 'contain', '50% 50%')).toEqual(SCREEN);
  });
});

describe('pictureGeometry', () => {
  it('leaves out the border and the padding of the image', () => {
    const image = document.createElement('img');
    image.style.border = '2px solid black';
    image.style.padding = '10px';
    Object.defineProperty(image, 'naturalWidth', { value: 800 });
    Object.defineProperty(image, 'naturalHeight', { value: 1200 });
    const box = { left: 100, top: 50, width: 424, height: 624, right: 524, bottom: 674, x: 100, y: 50 };
    Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ ...box, toJSON: () => box }) });
    document.body.append(image);

    const content = { left: 112, top: 62, width: 400, height: 600 };
    expect(pictureGeometry(image)).toEqual({ clip: content, picture: content });
    image.remove();
  });
});
