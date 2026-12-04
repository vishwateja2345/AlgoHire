type Crop = { x: number; y: number; width: number; height: number };

export async function loadQrReader(maxSide: number) {
  const { default: decode } = await import('jsqr');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('This browser could not prepare the QR reader.');

  return (source: CanvasImageSource, width: number, height: number, crop?: Crop): string | null => {
    if (width === 0 || height === 0) return null;
    const region = crop ?? { x: 0, y: 0, width, height };
    const scale = Math.min(1, maxSide / Math.max(region.width, region.height));
    const w = Math.max(1, Math.round(region.width * scale));
    const h = Math.max(1, Math.round(region.height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    context.drawImage(source, region.x, region.y, region.width, region.height, 0, 0, w, h);
    const { data } = context.getImageData(0, 0, w, h);
    return decode(data, w, h)?.data ?? null;
  };
}

export async function readQrImage(file: File, accepts: (code: string) => boolean): Promise<string | null> {
  if (file.size > 20 * 1024 * 1024) throw new Error('Choose an image smaller than 20 MB.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error('This file could not be opened as an image. Try a PNG or JPEG.');
    });
    const read = await loadQrReader(1800);
    const { naturalWidth: width, naturalHeight: height } = image;
    let firstCode = read(image, width, height);
    if (firstCode && accepts(firstCode)) return firstCode;

    // A full admit card includes text and photos. Isolate its QR and also allow for rotated photos.
    const crops = [
      { x: 0.4, y: 0.4 }, { x: 0.4, y: 0 }, { x: 0, y: 0.4 }, { x: 0, y: 0 },
    ];
    for (const crop of crops) {
      const found = read(image, width, height, {
        x: crop.x * width, y: crop.y * height, width: width * 0.6, height: height * 0.6,
      });
      if (found && accepts(found)) return found;
      firstCode ??= found;
    }
    return firstCode;
  } finally {
    URL.revokeObjectURL(url);
  }
}
