/** "2 GB", "500 MB": decimal units, as a file manager shows them. */
export function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `${Number((bytes / 1e9).toFixed(1))} GB` : `${Math.round(bytes / 1e6)} MB`;
}
