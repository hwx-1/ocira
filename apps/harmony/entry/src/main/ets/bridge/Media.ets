import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';

interface Attachment {
  name: string;
  size: number;
  mimeType: string;
  base64: string;
}

const b64 = new util.Base64Helper();

function mimeType(name: string): string {
  if (/\.(txt|md|markdown|jsonl|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|css|scss|less|html|htm|xml|yaml|yml|toml|ini|cfg|conf|env|csv|tsv|sql|sh|bash|zsh|log|dockerfile|gitignore)$/i.test(name)) return 'text/plain';
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  if (/\.json$/i.test(name)) return 'application/json';
  if (/\.docx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (/\.xlsx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (/\.pptx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
  return 'application/octet-stream';
}

// Only picker-granted URIs reach these helpers. No arbitrary path/URI comes
// from the renderer and no filesystem path is returned to it.
async function document(uri: string): Promise<Attachment> {
  const file = await fs.open(uri, fs.OpenMode.READ_ONLY);
  try {
    const size = (await fs.stat(file.fd)).size;
    if (size < 0 || size > 10 * 1024 * 1024) throw new Error('文件超过 10 MB 上限');
    const name = new fileUri.FileUri(uri).name;
    const mime = mimeType(name);
    // The shared picker sends text previews (32,000 UTF-16 code units), not
    // binary documents. Do not read and bridge four unused 10 MiB payloads.
    // Up to 3 UTF-8 bytes/unit, plus an optional BOM and truncation sentinel.
    const preview = mime === 'text/plain' || mime === 'application/json';
    const length = preview ? Math.min(size, 32000 * 3 + 8) : 0;
    const buffer = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const fragment = new ArrayBuffer(length - offset);
      // The file descriptor already advances on a short read. Supplying the
      // accumulated offset again skips bytes on sequential document providers.
      const count = await fs.read(file.fd, fragment);
      if (!count) throw new Error('没有读取到完整文件');
      buffer.set(new Uint8Array(fragment, 0, count), offset);
      offset += count;
    }
    const encoded = length > 0 ? await b64.encodeToString(buffer) : '';
    return { name, size, mimeType: mime, base64: encoded };
  } finally {
    await fs.close(file);
  }
}

// PixelMap packing strips EXIF, including rotation. Apply orientation before
// re-encoding so portrait captures don't arrive sideways at the model.
async function orient(source: image.ImageSource, map: image.PixelMap): Promise<void> {
  const value = await source.getImageProperty(image.PropertyKey.ORIENTATION).catch(() => '');
  switch (value) {
    case '2': case 'Top-right': await map.flip(true, false); break;
    case '3': case 'Bottom-right': await map.rotate(180); break;
    case '4': case 'Bottom-left': await map.flip(false, true); break;
    case '5': case 'Left-top':
      await map.flip(true, false);
      await map.rotate(270);
      break;
    case '6': case 'Right-top': await map.rotate(90); break;
    case '7': case 'Right-bottom':
      await map.flip(true, false);
      await map.rotate(90);
      break;
    case '8': case 'Left-bottom': await map.rotate(270); break;
  }
}

async function jpeg(uri: string, name: string): Promise<Attachment> {
  const file = await fs.open(uri, fs.OpenMode.READ_ONLY);
  try {
    const source = image.createImageSource(file.fd);
    try {
      const info = await source.getImageInfo();
      const edge = Math.max(info.size.width, info.size.height);
      if (edge <= 0 || edge > 65535) throw new Error('无法解析图片尺寸');
      const ratio = Math.min(1, 3072 / edge);
      const map = await source.createPixelMap({
        editable: true,
        desiredSize: {
          width: Math.max(1, Math.round(info.size.width * ratio)),
          height: Math.max(1, Math.round(info.size.height * ratio))
        }
      });
      try {
        await orient(source, map);
        const packer = image.createImagePacker();
        try {
          const bytes = await packer.packToData(map, { format: 'image/jpeg', quality: 72 });
          if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('图片超过 8 MB 上限');
          return {
            name, size: bytes.byteLength, mimeType: 'image/jpeg',
            base64: await b64.encodeToString(new Uint8Array(bytes))
          };
        } finally {
          await packer.release();
        }
      } finally {
        await map.release();
      }
    } finally {
      await source.release();
    }
  } finally {
    await fs.close(file);
  }
}

async function capture(context: common.UIAbilityContext): Promise<Attachment[]> {
  const path = context.cacheDir + '/ocira-shot-' + util.generateRandomUUID() + '.jpg';
  const writable = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE);
  await fs.close(writable);
  try {
    const result = await cameraPicker.pick(context, [cameraPicker.PickerMediaType.PHOTO], {
      cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
      saveUri: fileUri.getUriFromPath(path)
    });
    if (result.resultCode !== 0) return [];
    return [await jpeg(path, 'camera.jpg')];
  } finally {
    await fs.unlink(path).catch(() => {});
  }
}

export async function pickMedia(context: common.UIAbilityContext, method: string, limit: number): Promise<Attachment[]> {
  const max = Math.max(1, Math.min(4, Math.floor(limit || 4)));
  if (method === 'pick.camera') return capture(context);
  const output: Attachment[] = [];
  if (method === 'pick.images') {
    const selection = await new photoAccessHelper.PhotoViewPicker().select({
      MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE, maxSelectNumber: max
    });
    for (const uri of selection.photoUris.slice(0, max)) {
      output.push(await jpeg(uri, 'photo-' + (output.length + 1) + '.jpg'));
    }
  } else if (method === 'pick.files') {
    const uris = await new picker.DocumentViewPicker(context).select({ maxSelectNumber: max });
    for (const uri of uris.slice(0, max)) output.push(await document(uri));
  }
  return output;
}

export async function scan(context: common.UIAbilityContext): Promise<string | null> {
  try {
    const result = await scanBarcode.startScanForResult(context, {
      scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true, enableMultiMode: false
    });
    return result.originalValue || null;
  } catch (e) {
    if ((e as BusinessError).code === 1000500002) return null;
    throw new Error('无法启动扫码，请允许使用相机，或粘贴配对链接');
  }
}
