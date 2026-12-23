// Cài bản mới đè lên bản đang chạy rồi mở lại. Tệp truyền vào đã được đối chiếu mã kiểm tra.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const detached = (file, args) => new Promise((resolve, reject) => {
  const c = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  c.once('error', reject);
  c.once('spawn', () => { c.unref(); resolve(); });
});

// Chờ ứng dụng thoát, chép bản mới ra cạnh bản cũ rồi mới đổi chỗ, để hỏng giữa chừng vẫn còn bản cũ.
const MAC = `
pid=$1; dmg=$2; app=$3; mnt=$(mktemp -d)
i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done
rm -rf "$app.moi" "$app.cu"
if hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mnt" "$dmg" && ditto "$mnt/$(basename "$app")" "$app.moi" && codesign --verify --deep "$app.moi"; then
  mv "$app" "$app.cu" && { mv "$app.moi" "$app" || mv "$app.cu" "$app"; }
fi
hdiutil detach -quiet "$mnt"; rm -rf "$app.moi" "$app.cu"
open "$app"
`;

export async function install(file, quit) {
  if (process.platform === 'win32') await detached(file, ['/S', '--updated', '--force-run']);
  else {
    const app = path.resolve(process.execPath, '..', '..', '..');
    try {
      if (!app.endsWith('.app') || app.includes('/AppTranslocation/') || app.startsWith('/Volumes/')) throw new Error();
      fs.accessSync(path.dirname(app), fs.constants.W_OK);
    } catch { throw new Error('Hãy kéo ứng dụng vào thư mục Applications rồi mở lại từ đó, để ứng dụng tự cập nhật được.'); }
    await detached('/bin/sh', ['-c', MAC, 'sh', String(process.pid), file, app]);
  }
  quit();
}
