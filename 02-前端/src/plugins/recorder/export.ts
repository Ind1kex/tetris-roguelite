/**
 * 对局记录插件 —— 浏览器导出辅助
 *
 * 只使用标准 Web API（Blob + <a download>），因此浏览器与 Tauri/WebView2 均可用；
 * 不依赖任何 Tauri/native 命令，也不需要网络或文件系统权限。
 * 若最终壳层拦截下载，后续只需在这里替换为壳层提供的保存命令，采集层不受影响。
 */
export function downloadTextFile(filename: string, text: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('当前环境不支持浏览器下载导出');
  }
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // 延迟释放，兼容部分 WebView 对 blob URL 的延迟读取。
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function safeFileToken(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'record';
}
