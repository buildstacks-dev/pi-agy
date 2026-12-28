import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute } from 'node:path';

export type Launch = Readonly<{ binary: string; cwd: string }>;

/** Only an installed program named `agy`, by absolute path. No PATH search, extra arguments or fallback. */
export function validate({ binary, cwd }: Launch): Launch {
  if (!isAbsolute(binary) || basename(binary) !== 'agy' || !isAbsolute(cwd) ||
      !process.env.HOME || !isAbsolute(process.env.HOME) || process.platform === 'win32') {
    throw Error('Expected absolute AGY executable and workspace paths');
  }
  try {
    const path = realpathSync(binary);
    if (basename(path) !== 'agy' || !statSync(path).isFile() || !statSync(cwd).isDirectory()) throw Error();
    accessSync(path, constants.X_OK);
    return { binary: path, cwd: realpathSync(cwd) };
  } catch { throw Error('AGY unavailable. Install agy or set PI_AGY_BIN to its absolute path.'); }
}

const folders = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];
const network = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO', 'NODE_EXTRA_CA_CERTS',
];

/** The user's PATH without empty or relative entries, which would mean the project folder. */
function searchPath(): string {
  const own = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  return [...own, ...folders.filter(folder => !own.includes(folder))].join(delimiter);
}

/**
 * AGY gets this short list, not Pi's environment, so Pi's API keys and tokens are not passed on.
 * Runs twice, in Pi for the watchdog and in the watchdog for AGY, so its output must pass through it unchanged.
 */
export function environment(): NodeJS.ProcessEnv {
  return Object.assign(Object.create(null), {
    // Node otherwise passes coverage on by itself, even with an explicit environment.
    HOME: process.env.HOME, PATH: searchPath(), LANG: 'en_US.UTF-8', NODE_V8_COVERAGE: undefined,
    // AGY 1.6.4 uses SSH_CONNECTION to select its signed-in headless profile.
    SSH_CONNECTION: process.env.SSH_CONNECTION,
    ...Object.fromEntries(network.map(name => [name, process.env[name]])),
    ...(process.platform === 'linux' && !process.env.SSH_CONNECTION ? {
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    } : {}),
  });
}
