/**
 * Multer / busboy 常把 UTF-8 文件名按 latin1 读入，导致中文乱码。
 * 将疑似 mojibake 还原为 UTF-8。
 */
export function decodeUploadFilename(name: string): string {
  const raw = String(name || '').trim();
  if (!raw) return 'upload.bin';

  if (!looksLikeMojibake(raw)) return raw;

  try {
    const fixed = Buffer.from(raw, 'latin1').toString('utf8');
    if (!fixed || fixed.includes('\uFFFD')) return raw;
    // 还原后应更像正常文件名
    if (looksLikeMojibake(fixed) && fixed.length >= raw.length) return raw;
    return fixed;
  } catch {
    return raw;
  }
}

function looksLikeMojibake(name: string): boolean {
  // 典型：UTF-8 中文被当成 Latin-1 后出现 Ã、Â、å、æ、ä 等
  if (/[ÃÂåæäöü]/.test(name)) return true;
  // 连续高位 Latin-1 字符
  if (/[\u00C0-\u00FF]{2,}/.test(name)) return true;
  return false;
}
