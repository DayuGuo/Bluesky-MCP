// Accept only an https origin. A trailing slash is ignored so a fresh deploy
// does not 404 when the Worker URL is copied with one.
export function canonicalPublicOrigin(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    if (url.pathname !== "/") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
