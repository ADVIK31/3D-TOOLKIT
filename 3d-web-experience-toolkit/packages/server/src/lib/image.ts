import { ToolkitError, readFileLimited, resolveInside } from '@3dx/core';

/**
 * Accepts either a path inside projectRoot or a `data:image/...;base64,` URL (which is what other tools return while
 * writes are disabled, so tool output can be chained without writing files).
 */
export async function loadImageInput(root: string, value: string, maxBytes: number): Promise<Buffer> {
  if (value.startsWith('data:')) {
    const m = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,([A-Za-z0-9+/=\s]+)$/.exec(value);
    if (!m) throw new ToolkitError('INVALID_INPUT', 'Unsupported data URL (expected a base64 image).');
    const buf = Buffer.from(m[1]!, 'base64');
    if (buf.length > maxBytes) throw new ToolkitError('LIMIT_EXCEEDED', `Image is ${buf.length} bytes; limit is ${maxBytes}`);
    return buf;
  }
  return readFileLimited(resolveInside(root, value, { mustExist: true }), maxBytes);
}
