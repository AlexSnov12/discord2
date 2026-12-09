import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

export interface FakeYtDlp {
  dir: string;
  /** Path to the executable to put in `config.ytDlpPath`. */
  bin: string;
  cacheDir: string;
  /** Every invocation, one line of arguments each. */
  callsFile: string;
  /** JSON that `--dump-single-json` calls print. */
  setJson: (value: unknown) => void;
  /** JSON for `ytsearchN:<query>` calls whose query (letters/digits only, lowercase) equals `query`. */
  setSearch: (query: string, value: unknown) => void;
}

/**
 * Creates a shell script that imitates yt-dlp: `--dump-single-json` prints the
 * JSON set with `setJson` (exit 1 when none was set or the URL contains
 * "fail"); `-o TEMPLATE` writes a small fake mp4 to the template path.
 */
export function createFakeYtDlp(): FakeYtDlp {
  const dir = mkdtempSync(join(tmpdir(), 'fake-ytdlp-'));
  const bin = join(dir, 'yt-dlp');
  const jsonFile = join(dir, 'out.json');
  const callsFile = join(dir, 'calls.log');
  // Paths inside the bash script always use forward slashes (Git Bash/MSYS accept `C:/...` too).
  const sh = (p: string) => p.split(sep).join('/');
  writeFileSync(
    bin,
    `#!/bin/bash
echo "$*" >> "${sh(callsFile)}"
last="\${@: -1}"
case "$last" in *fail*) exit 1;; esac
out=""; json=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift;;
    --dump-single-json) json=1;;
  esac
  shift
done
if [ $json = 1 ]; then
  q=$(printf '%s' "\${last#*:}" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9')
  if [ -f "${sh(dir)}/q/$q.json" ]; then cat "${sh(dir)}/q/$q.json"; exit 0; fi
  [ -f "${sh(jsonFile)}" ] || exit 1
  cat "${sh(jsonFile)}"; exit 0
fi
if [ -n "$out" ]; then
  printf '0123456789abcdefghij' > "\${out//%(ext)s/mp4}"
  exit 0
fi
exit 1
`,
  );
  mkdirSync(join(dir, 'q'));
  chmodSync(bin, 0o755);
  return {
    dir,
    bin,
    cacheDir: join(dir, 'cache'),
    callsFile,
    setJson: (value) => writeFileSync(jsonFile, JSON.stringify(value)),
    setSearch: (query, value) => writeFileSync(join(dir, 'q', `${query.toLowerCase().replace(/[^a-z0-9]/g, '')}.json`), JSON.stringify(value)),
  };
}
