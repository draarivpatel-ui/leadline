/** File sizes as the page writes them. */
export function formatFileSize(bytes: number): string {
  // Rounded before choosing the unit so 1023.96 KB becomes 1.0 MB, not 1024.0 KB.
  const kb = Math.round((bytes / 1024) * 10) / 10;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
