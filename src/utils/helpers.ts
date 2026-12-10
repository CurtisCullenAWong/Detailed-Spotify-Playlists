import type { Track } from "../data";

export const sameTrackOrder = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((trackId, index) => trackId === right[index]);

export const getTrackOrderKey = (track: Track): string => track.rowKey ?? String(track.id);

export const applyTrackOrder = (tracks: Track[], trackOrder: string[]): Track[] => {
  if (!trackOrder || trackOrder.length !== tracks.length) {
    return tracks;
  }
  const trackMap = new Map(tracks.map(track => [getTrackOrderKey(track), track] as const));
  const ordered = trackOrder.map(id => trackMap.get(id)).filter((t): t is Track => t !== undefined && t !== null);
  if (ordered.length !== tracks.length) {
    return tracks;
  }
  return ordered;
};
