/** How long ago something happened, in the coarsest unit a person would use. */
export function elapsedWords(sinceIso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(sinceIso)) / 60_000));
  if (minutes < 1) return 'under a minute ago';
  if (minutes === 1) return '1 minute ago';
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? 'about an hour ago' : `about ${hours} hours ago`;
  return `about ${Math.round(hours / 24)} days ago`;
}
