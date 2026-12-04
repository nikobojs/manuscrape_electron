export function isMac(): boolean {
  return process.platform === "darwin";
}

// kept as explicit paths (instead of plain "else" branches) so the overlay
// behavior can branch further later, e.g. per desktop environment on linux
export function isLinux(): boolean {
  return process.platform === "linux";
}

export function isWindows(): boolean {
  return process.platform === "win32";
}
