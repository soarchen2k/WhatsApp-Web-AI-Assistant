const extensionKinds = new Map([
  ['jpg', 'image'], ['jpeg', 'image'], ['png', 'image'], ['gif', 'image'],
  ['webp', 'image'], ['bmp', 'image'], ['heic', 'image'], ['heif', 'image'], ['avif', 'image'],
  ['mp4', 'video'], ['m4v', 'video'], ['mov', 'video'], ['webm', 'video'], ['ogv', 'video'], ['3gp', 'video'],
  ['mp3', 'audio'], ['m4a', 'audio'], ['aac', 'audio'], ['wav', 'audio'], ['oga', 'audio'], ['ogg', 'audio'], ['opus', 'audio'], ['amr', 'audio'],
  ['pdf', 'file'], ['doc', 'file'], ['docx', 'file'], ['xls', 'file'], ['xlsx', 'file'],
  ['ppt', 'file'], ['pptx', 'file'], ['txt', 'file'], ['csv', 'file'], ['rtf', 'file'],
  ['odt', 'file'], ['ods', 'file'], ['odp', 'file'], ['zip', 'file'], ['rar', 'file'],
  ['7z', 'file'], ['tar', 'file'], ['gz', 'file'], ['json', 'file']
]);

const mimeExtensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/gif', 'gif'], ['image/webp', 'webp'],
  ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['video/quicktime', 'mov'],
  ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a'], ['audio/ogg', 'ogg'], ['audio/opus', 'opus'],
  ['audio/wav', 'wav'], ['application/pdf', 'pdf'], ['application/zip', 'zip'],
  ['application/msword', 'doc'], ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'], ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/vnd.ms-powerpoint', 'ppt'], ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx']
]);

function getExtension(value) {
  const candidate = String(value || '').split(/[?#]/, 1)[0].split('/').at(-1);
  const match = candidate.match(/\.([a-z0-9]{1,10})$/i);
  return match ? match[1].toLowerCase() : '';
}

export function inferAttachmentKind({ mimeType = '', filename = '', src = '', context = '', downloadable = false } = {}) {
  const mime = String(mimeType).split(';', 1)[0].trim().toLowerCase();
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';

  const extension = getExtension(filename) || getExtension(src);
  const extensionKind = extensionKinds.get(extension);
  if (extensionKind) return extensionKind;
  if (mime.startsWith('application/') || mime.startsWith('text/') || downloadable || /document|attachment|\bfile\b/i.test(context)) {
    return 'file';
  }
  return '';
}

export function chooseBestAttachmentRenditions(assets) {
  const bestIndices = new Map();
  assets.forEach((asset, index) => {
    if (asset.kind !== 'image') return;
    const identity = [asset.role || 'attachment', asset.renditionGroupId || asset.stableAttachmentId || asset.attachmentKey || asset.source || index].join('|');
    const previousIndex = bestIndices.get(identity);
    if (previousIndex === undefined || (asset.blob?.size || 0) > (assets[previousIndex].blob?.size || 0)) bestIndices.set(identity, index);
  });
  return assets.filter((asset, index) => {
    if (asset.kind !== 'image') return true;
    const identity = [asset.role || 'attachment', asset.renditionGroupId || asset.stableAttachmentId || asset.attachmentKey || asset.source || index].join('|');
    return bestIndices.get(identity) === index;
  });
}

export function safeAttachmentFilename(filename, fallback, mimeType = '') {
  const source = String(filename || '').trim().split(/[\\/]/).at(-1) || String(fallback || 'attachment');
  let safe = source
    .replace(/[\x00-\x1f\x7f<>:"|?*\\/]/g, '_')
    .replace(/^\.+|[. ]+$/g, '')
    .slice(0, 120);
  if (!safe) safe = String(fallback || 'attachment').replace(/[^a-z0-9._-]/gi, '_');
  if (!getExtension(safe)) {
    const extension = mimeExtensions.get(String(mimeType).split(';', 1)[0].trim().toLowerCase());
    safe += '.' + (extension || 'bin');
  }
  return safe;
}
