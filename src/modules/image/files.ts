/**
 * Image files on disk: content check, the private temp directory that Gemini
 * results are written to, and saving without replacing existing files.
 */

import { chmod, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

/** Upper bound for one image, in either direction. */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

export interface ImageType {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  extension: '.png' | '.jpg' | '.webp' | '.gif';
}

/** Identify an image by its leading bytes. The content-type header is only a claim. */
export function detectImageType(data: Buffer): ImageType | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', extension: '.png' };
  }
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { mimeType: 'image/jpeg', extension: '.jpg' };
  }
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', extension: '.webp' };
  }
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) {
    return { mimeType: 'image/gif', extension: '.gif' };
  }
  return undefined;
}

export function requireImage(data: Buffer): ImageType {
  const type = detectImageType(data);
  if (!type) throw new Error('The content is not a PNG, JPEG, WebP or GIF image');
  return type;
}

/**
 * True iff `candidate` resolves to `dir` itself or a path strictly inside it.
 * Uses path.relative so traversal ("../") and sibling-prefix
 * ("dir-elsewhere") payloads are both rejected. A plain string startsWith
 * catches neither.
 */
function isWithinDir(dir: string, candidate: string): boolean {
  const rel = relative(resolve(dir), resolve(candidate));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function tempImageDir(): string {
  return join(tmpdir(), 'personal-suite-images');
}

/**
 * The name of the temp directory is predictable and /tmp is shared, so another
 * local user can create it first and fill it with links. Only accept a real
 * directory that belongs to us.
 */
async function assertOwnTempDir(dir: string): Promise<void> {
  const info = await lstat(dir);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`${dir} is not a directory owned by the current user`);
  }
}

export async function ensureTempImageDir(): Promise<string> {
  const dir = tempImageDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertOwnTempDir(dir);
  await chmod(dir, 0o700);
  return dir;
}

/** Read a Gemini result. Links are resolved before the containment check. */
export async function readTempImage(rawPath: string): Promise<Buffer> {
  const dir = tempImageDir();
  const outside = new Error(
    `Local file path not in expected temp directory. Only files from ${dir} are allowed.`,
  );
  if (!isWithinDir(dir, rawPath)) throw outside;
  await assertOwnTempDir(dir);
  const real = await realpath(rawPath);
  if (!isWithinDir(await realpath(dir), real)) throw outside;
  const info = await stat(real);
  if (!info.isFile()) throw new Error('Local path is not a file');
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`Image is larger than ${MAX_IMAGE_BYTES} bytes`);
  return readFile(real);
}

/** Read a response body, stopping at the size limit instead of after it. */
export async function readImageResponse(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error(`Image is larger than ${MAX_IMAGE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Save under `name`, or `name-1`, `name-2`, ... when that is taken. The "wx" flag
 * refuses existing files and links in one step, so nothing is ever replaced.
 */
export async function saveImage(dir: string, name: string, type: ImageType, data: Buffer): Promise<string> {
  const fullName = IMAGE_EXTENSIONS.includes(extname(name).toLowerCase()) ? name : `${name}${type.extension}`;
  const { name: stem, ext } = parse(fullName);
  await mkdir(dir, { recursive: true });
  for (let n = 0; n < 1000; n++) {
    const path = join(dir, n === 0 ? fullName : `${stem}-${n}${ext}`);
    try {
      await writeFile(path, data, { flag: 'wx' });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`No free file name left for ${fullName} in ${dir}`);
}
