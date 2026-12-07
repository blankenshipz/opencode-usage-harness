// 0.4.6 (H1): credential directories under $HOME. One list for the shell classifier (full-auto.mjs)
// and the tool-level check (auto-permission.mjs credentialPath).
import path from 'node:path';

export const CREDENTIAL_DIRS = ['.ssh', '.aws', '.config/gh', '.docker', '.kube', '.claude', '.gnupg', '.password-store',
  '.config/gcloud', '.azure', '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium', '.config/rclone'];

const inside = (root, target) => target === root || target.startsWith(root + '/');

// The credential directory (absolute) that contains or equals target, else undefined.
export function credentialDirOf(target, home) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || !home) return undefined;
  const t = path.resolve(target);
  return CREDENTIAL_DIRS.map(d => path.join(home, d)).find(d => inside(d, t));
}

// Files inside a credential directory that are not secrets: ssh public keys, known_hosts,
// authorized_keys and config; Claude settings/instructions (not dotfiles, not credential/token/auth names).
export function credentialFileIsPublic(target, dir) {
  if (!dir || target === dir || /[*?[\]{}]/.test(target)) return false;
  const rel = target.slice(dir.length + 1);
  const base = path.basename(target);
  if (dir.endsWith('/.ssh')) return !rel.includes('/') && /(\.pub|^known_hosts.*|^authorized_keys.*|^config)$/i.test(base);
  if (dir.endsWith('/.claude')) return !rel.split('/').some(p => p.startsWith('.')) && !/cred|token|auth|secret|key|session|oauth/i.test(rel);
  return false;
}
