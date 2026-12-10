import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  Check,
  ListMusic,
  Columns3,
  ChevronsUpDown,
  ChevronsDownUp,
  Trash2,
  Plus,
  Volume2,
  Pencil,
  Copy,
  Search,
  Play,
  Heart,
  RadioTower,
  Music2,
  Zap,
  RefreshCw,
  Menu,
} from "lucide-react";
import { toast } from "sonner";
import type { Playlist, Track, GroupByOption } from "../../../data";
import { ALL_COLUMNS, GROUP_BY_LABELS } from "../../../data";
import { loadPreferences, PreferenceUpdaters, savePreferences } from "../../../utils/userPreferences";
import { getPlaylistTrackCount, isUrlOrData, playTrackSequence } from "../../../utils/spotifyHelpers";
import { formatDate } from "../../../utils/formatters";
import {
  getPlaylistSnapshotId,
  reorderPlaylistTracks,
  addTracksToPlaylist,
  removeTracksFromPlaylist,
  removePlaylistTracksByPosition,
} from "../../../utils/spotifyApi";
import EditPlaylistModal from "../../components/EditPlaylistModal";
import { TextCarousel } from "../../components/ui/TextCarousel";
import { ImageWithFallback } from "../../components/figma/ImageWithFallback";
import { sameTrackOrder, getTrackOrderKey, applyTrackOrder } from "../../../utils/helpers";

const LAZY_ROW_STEP = 50; // rows rendered per batch

/** Identity for songs that are explicitly the same: exact title and full artist credit. */
const getExactSongKey = (track: Track): string => `${track.title}\u0000${track.artist}`;

type SortKey = keyof Track | null;
type GroupBy = GroupByOption;
type SortDir = "asc" | "desc";
const compareTracks = (a: Track, b: Track, key: SortKey, dir: SortDir): number => {
  if (!key) return 0;
  const va = a[key as keyof Track];
  const vb = b[key as keyof Track];

  if ((va === undefined || va === null) && (vb === undefined || vb === null)) return 0;
  if (va === undefined || va === null) return 1;
  if (vb === undefined || vb === null) return -1;

  let cmp = 0;
  if (key === "duration") {
    cmp = a.durationMs - b.durationMs;
  } else if (key === "releaseDate") {
    const da = a.releaseDate || String(a.releaseYear || "");
    const db = b.releaseDate || String(b.releaseYear || "");
    cmp = da.localeCompare(db, undefined, { sensitivity: "base", numeric: true });
  } else if (typeof va === "number" && typeof vb === "number") {
    cmp = va - vb;
  } else {
    cmp = String(va).localeCompare(String(vb), undefined, { sensitivity: "base", numeric: true });
  }

  const primaryResult = dir === "asc" ? cmp : -cmp;
  if (primaryResult !== 0) return primaryResult;

  // Fallback secondary tie-breaker: deterministic comparison by title, then id
  const titleCmp = (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base", numeric: true });
  if (titleCmp !== 0) return titleCmp;
  return String(a.id).localeCompare(String(b.id));
};

const GROUP_SORT_OPTIONS_ALL = [
  { id: "name", label: "Group Name" },
  { id: "count", label: "Track Count" },
  { id: "popularity", label: "Popularity" },
  { id: "releaseDate", label: "Release Date" },
  { id: "dateAdded", label: "Date Added" },
  { id: "duration", label: "Duration" },
  { id: "bpm", label: "BPM" },
  { id: "energy", label: "Energy" },
  { id: "danceability", label: "Danceability" },
  { id: "valence", label: "Valence" },
  { id: "acousticness", label: "Acousticness" },
  { id: "instrumentalness", label: "Instrumentalness" },
  { id: "speechiness", label: "Speechiness" },
  { id: "liveness", label: "Liveness" },
  { id: "loudness", label: "Loudness" },
  { id: "custom", label: "Custom Order" },
];

/** Returns the sort-groups-by options that are meaningful for a given group-by field. */
const getGroupSortOptionsForField = (
  field: GroupByOption,
  enableDeprecatedApis: boolean
): typeof GROUP_SORT_OPTIONS_ALL => {
  // Always include these base options
  const base = ["name", "count", "duration", "dateAdded", "custom"];

  // "Release Date" as a sort key is redundant when the groups ARE years
  if (field !== "releaseYear") base.push("releaseDate");

  // Deprecated audio-feature options
  const deprecated = ["popularity", "bpm", "energy", "danceability", "valence", "acousticness", "instrumentalness", "speechiness", "liveness", "loudness"];

  const allowed = new Set([...base, ...(enableDeprecatedApis ? deprecated : [])]);
  return GROUP_SORT_OPTIONS_ALL.filter(opt => allowed.has(opt.id));
};

const compareGroups = (
  labelA: string,
  tracksA: Track[],
  labelB: string,
  tracksB: Track[],
  groupByField: GroupBy,
  sortKey: string,
  dir: SortDir,
  trackIndices?: Map<Track, number>
): number => {
  let cmp = 0;

  if (sortKey === "custom" && trackIndices) {
    const getMinIndex = (tracks: Track[]) => {
      if (tracks.length === 0) return Infinity;
      let minIdx = Infinity;
      for (const t of tracks) {
        const idx = trackIndices.get(t) ?? Infinity;
        if (idx < minIdx) minIdx = idx;
      }
      return minIdx;
    };
    const valA = getMinIndex(tracksA);
    const valB = getMinIndex(tracksB);
    cmp = valA - valB;
  } else if (sortKey === "name") {
    if (groupByField === "releaseYear") {
      const numA = parseInt(labelA, 10) || 0;
      const numB = parseInt(labelB, 10) || 0;
      cmp = numA - numB;
    } else {
      cmp = labelA.localeCompare(labelB, undefined, { sensitivity: "base", numeric: true });
    }
  } else if (sortKey === "count") {
    const valA = tracksA.length;
    const valB = tracksB.length;
    cmp = valA - valB;
  } else if (sortKey === "duration") {
    const valA = tracksA.reduce((sum, t) => sum + (t.durationMs || 0), 0);
    const valB = tracksB.reduce((sum, t) => sum + (t.durationMs || 0), 0);
    cmp = valA - valB;
  } else if (sortKey === "releaseDate") {
    const getAvgDate = (tracks: Track[]) => {
      if (tracks.length === 0) return 0;
      let sum = 0;
      let count = 0;
      for (const t of tracks) {
        const dateStr = t.releaseDate || (t.releaseYear ? `${t.releaseYear}-01-01` : null);
        if (dateStr) {
          const ms = Date.parse(dateStr);
          if (!isNaN(ms)) {
            sum += ms;
            count++;
          }
        }
      }
      return count > 0 ? sum / count : 0;
    };
    const valA = getAvgDate(tracksA);
    const valB = getAvgDate(tracksB);
    cmp = valA - valB;
  } else if (sortKey === "dateAdded") {
    const getAvgDateAdded = (tracks: Track[]) => {
      if (tracks.length === 0) return 0;
      let sum = 0;
      let count = 0;
      for (const t of tracks) {
        if (t.dateAdded) {
          const ms = Date.parse(t.dateAdded);
          if (!isNaN(ms)) {
            sum += ms;
            count++;
          }
        }
      }
      return count > 0 ? sum / count : 0;
    };
    const valA = getAvgDateAdded(tracksA);
    const valB = getAvgDateAdded(tracksB);
    cmp = valA - valB;
  } else {
    const getAvgField = (tracks: Track[], key: keyof Track) => {
      if (tracks.length === 0) return 0;
      let sum = 0;
      let count = 0;
      for (const t of tracks) {
        const val = t[key];
        if (typeof val === "number") {
          sum += val;
          count++;
        }
      }
      return count > 0 ? sum / count : 0;
    };

    const fieldKey = sortKey as keyof Track;
    const valA = getAvgField(tracksA, fieldKey);
    const valB = getAvgField(tracksB, fieldKey);
    cmp = valA - valB;
  }

  const primaryResult = dir === "asc" ? cmp : -cmp;
  if (primaryResult !== 0) return primaryResult;

  // Secondary tie-breaker: compare group labels alphabetically for deterministic ordering
  return labelA.localeCompare(labelB, undefined, { sensitivity: "base", numeric: true });
};

interface WorkspaceProps {
  playlists: Playlist[];
  setPlaylists: React.Dispatch<React.SetStateAction<Playlist[]>>;
  currentUserId?: string;
  selectedPlaylistId: string | number;
  setSelectedPlaylistId: (id: string | number) => void;
  playlistTracks: Track[];
  loadingTracks: boolean;
  loadingTracksProgress: number;
  setPlaylistTracks: React.Dispatch<React.SetStateAction<Track[]>>;
  likedSongsCount: number;
  setLikedSongsCount: React.Dispatch<React.SetStateAction<number>>;
  onForceCompleteFetch: () => void;
  currentPlaybackTrackId: string | null;
  enableDeprecatedApis: boolean;
  setPlayingPlaylistId: (id: string | number | null) => void;
  onToggleMobileSidebar?: () => void;
  onNavigateToArtist: (id: string) => void;
  onNavigateToTrack: (id: string | number) => void;
  onNavigateToAlbum: (id: string) => void;
  hasMoreTracks?: boolean;
  onLoadMoreTracks?: () => void;
  onEnsureAllTracksLoaded?: () => void;
}

export default function Workspace({
  playlists,
  setPlaylists,
  currentUserId,
  selectedPlaylistId,
  playlistTracks,
  loadingTracks,
  loadingTracksProgress,
  setPlaylistTracks,
  likedSongsCount,
  setLikedSongsCount,
  onForceCompleteFetch,
  currentPlaybackTrackId,
  enableDeprecatedApis,
  setPlayingPlaylistId,
  onToggleMobileSidebar,
  onNavigateToArtist,
  onNavigateToTrack,
  onNavigateToAlbum,
  hasMoreTracks,
  onLoadMoreTracks,
  onEnsureAllTracksLoaded,
}: WorkspaceProps) {
  const preferences = loadPreferences();

  const [search, setSearch] = useState(preferences.workspaceSearch);
  const [showOverlap, setShowOverlap] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);

  // Dropdown refs and position state for portaling
  const groupByBtnRef = useRef<HTMLButtonElement>(null);
  const subGroupByBtnRef = useRef<HTMLButtonElement>(null);
  const columnsBtnRef = useRef<HTMLButtonElement>(null);
  const playlistFlyoutBtnRef = useRef<HTMLButtonElement>(null);

  const [groupByDropdownPos, setGroupByDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [subGroupByDropdownPos, setSubGroupByDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [columnsDropdownPos, setColumnsDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [playlistFlyoutDropdownPos, setPlaylistFlyoutDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [createModalTrackUris, setCreateModalTrackUris] = useState<string[]>([]);
  const [groupBy, setGroupBy] = useState<GroupBy>(preferences.workspaceGroupBy);
  const [groupByDir, setGroupByDir] = useState<SortDir>(preferences.workspaceGroupByDir ?? "asc");
  const [groupBySortKey, setGroupBySortKey] = useState<string>(preferences.workspaceGroupBySortKey ?? "name");
  const [subGroupBy, setSubGroupBy] = useState<GroupBy>(preferences.workspaceSubGroupBy ?? "none");
  const [subGroupByDir, setSubGroupByDir] = useState<SortDir>(preferences.workspaceSubGroupByDir ?? "asc");
  const [subGroupBySortKey, setSubGroupBySortKey] = useState<string>(preferences.workspaceSubGroupBySortKey ?? "name");
  const [subGroupByOpen, setSubGroupByOpen] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>(preferences.workspaceSortKey as SortKey);
  const [sortDir, setSortDir] = useState<SortDir>(preferences.workspaceSortDir);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastClickedIndexRef = useRef<number | null>(null);
  const [sortingProgress, setSortingProgress] = useState<number | null>(null);
  const [groupByOpen, setGroupByOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [playlistFlyoutOpen, setPlaylistFlyoutOpen] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [trackOrders, setTrackOrders] = useState<Record<string, string[]>>({});
  const [isSavingTrackOrder, setIsSavingTrackOrder] = useState(false);
  const [isRemovingDuplicates, setIsRemovingDuplicates] = useState(false);
  const [isRemovingIdentical, setIsRemovingIdentical] = useState(false);
  // Lazy rendering: number of rows currently rendered
  const [visibleRowCount, setVisibleRowCount] = useState(LAZY_ROW_STEP);
  const lazyTriggerRef = useRef<HTMLTableRowElement>(null);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const trackDragItemRef = useRef<string | null>(null);
  const trackDragOverRef = useRef<string | null>(null);
  const groupDragItemRef = useRef<string | null>(null);
  const groupDragOverRef = useRef<string | null>(null);

  type ColId = "title" | "trackNumber" | "artist" | "firstArtist" | "album" | "genre" | "firstGenre" | "releaseYear" | "releaseDate" | "dateAdded" | "bpm" | "energy" | "popularity" | "duration" | "danceability" | "valence" | "acousticness" | "instrumentalness" | "speechiness" | "liveness" | "loudness";

  const colMinWidths: Record<ColId, string> = {
    title: "min-w-[360px]",
    trackNumber: "min-w-[120px]",
    artist: "min-w-[240px]",
    firstArtist: "min-w-[240px]",
    album: "min-w-[240px]",
    genre: "min-w-[120px]",
    firstGenre: "min-w-[120px]",
    releaseYear: "min-w-[90px]",
    releaseDate: "min-w-[130px]",
    dateAdded: "min-w-[160px]",
    bpm: "min-w-[80px]",
    popularity: "min-w-[120px]",
    duration: "min-w-[90px]",
    energy: "min-w-[115px]",
    danceability: "min-w-[115px]",
    valence: "min-w-[115px]",
    acousticness: "min-w-[115px]",
    instrumentalness: "min-w-[115px]",
    speechiness: "min-w-[115px]",
    liveness: "min-w-[115px]",
    loudness: "min-w-[95px]"
  };

  const isColCentered = (col: ColId): boolean => {
    return col !== "title" && col !== "artist" && col !== "firstArtist" && col !== "album" && col !== "genre" && col !== "firstGenre";
  };

  const [columnOrder, setColumnOrder] = useState<ColId[]>(preferences.workspaceColumnOrder as ColId[]);
  const [visibleCols, setVisibleCols] = useState<Set<ColId>>(new Set(preferences.workspaceVisibleColumns as ColId[]));
  const dragColRef = useRef<ColId | null>(null);
  const dragOverColRef = useRef<ColId | null>(null);

  const DEPRECATED_COLUMNS = React.useMemo(() => new Set<ColId>([
    "genre", "firstGenre", "bpm", "energy", "popularity", "danceability", "valence",
    "acousticness", "instrumentalness", "speechiness", "liveness", "loudness"
  ]), []);

  const GROUPABLE_COLUMNS = React.useMemo(() => ALL_COLUMNS.filter((column) => column.groupable), []);

  const visibleGroupSortOptions = React.useMemo(() => {
    return getGroupSortOptionsForField(groupBy === "none" ? "artist" : groupBy, enableDeprecatedApis);
  }, [groupBy, enableDeprecatedApis]);

  const visibleSubGroupSortOptions = React.useMemo(() => {
    return getGroupSortOptionsForField(subGroupBy === "none" ? "artist" : subGroupBy, enableDeprecatedApis);
  }, [subGroupBy, enableDeprecatedApis]);

  const activeColumnsCount = React.useMemo(() => {
    return columnOrder
      .filter(id => visibleCols.has(id))
      .filter(id => enableDeprecatedApis || !DEPRECATED_COLUMNS.has(id)).length;
  }, [columnOrder, visibleCols, enableDeprecatedApis, DEPRECATED_COLUMNS]);

  const totalColSpan = 2 + activeColumnsCount;

  useEffect(() => {
    if (!enableDeprecatedApis) {
      if (sortKey && DEPRECATED_COLUMNS.has(sortKey as ColId)) {
        setSortKey(null);
      }
      if (groupBy === "genre" || groupBy === "firstGenre") {
        setGroupBy("none");
      }
      if (subGroupBy === "genre" || subGroupBy === "firstGenre") {
        setSubGroupBy("none");
      }
    }
  }, [enableDeprecatedApis, sortKey, groupBy, subGroupBy, DEPRECATED_COLUMNS]);

  useEffect(() => {
    if (groupBy === "none" && subGroupBy === "none") return;
    setVisibleCols(prev => {
      const next = new Set(prev);
      let changed = false;
      if (groupBy !== "none" && !next.has(groupBy as ColId)) {
        next.add(groupBy as ColId);
        changed = true;
      }
      if (subGroupBy !== "none" && !next.has(subGroupBy as ColId)) {
        next.add(subGroupBy as ColId);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [groupBy, subGroupBy]);

  // Reset sort keys when they're no longer valid for the chosen group-by field
  useEffect(() => {
    const groupOpts = getGroupSortOptionsForField(groupBy === "none" ? "artist" : groupBy, enableDeprecatedApis);
    if (!groupOpts.some(o => o.id === groupBySortKey)) {
      setGroupBySortKey("name");
    }
  }, [groupBy, enableDeprecatedApis, groupBySortKey]);

  useEffect(() => {
    const subOpts = getGroupSortOptionsForField(subGroupBy === "none" ? "artist" : subGroupBy, enableDeprecatedApis);
    if (!subOpts.some(o => o.id === subGroupBySortKey)) {
      setSubGroupBySortKey("name");
    }
  }, [subGroupBy, enableDeprecatedApis, subGroupBySortKey]);

  const activePlaylist = playlists.find(p => String(p.id) === String(selectedPlaylistId));
  const currentPlaylistKey = String(selectedPlaylistId);
  const playlistName =
    selectedPlaylistId === "liked" ? "Liked Songs" :
      selectedPlaylistId === "all_my" ? "All My Songs" :
        selectedPlaylistId === "all_followed" ? "All Followed Songs" :
          selectedPlaylistId === "all_songs" ? "All Songs" :
            activePlaylist?.name || "Playlist View";
  const playlistDesc =
    selectedPlaylistId === "liked" ? "Your personal favorite tracks synced from Spotify" :
      selectedPlaylistId === "all_my" ? "Compiled list of all your liked songs and personal playlists" :
        selectedPlaylistId === "all_followed" ? "Compiled list of all tracks from playlists you follow" :
          selectedPlaylistId === "all_songs" ? "Every track in your library compiled into one virtual playlist" :
            activePlaylist?.desc || "Compiled track analysis and filtering criteria";
  const playlistCover =
    selectedPlaylistId === "liked" ? "" :
      selectedPlaylistId === "all_my" ? "bg-gradient-to-br from-blue-600 to-indigo-700" :
        selectedPlaylistId === "all_followed" ? "bg-gradient-to-br from-purple-600 to-violet-700" :
          selectedPlaylistId === "all_songs" ? "bg-gradient-to-br from-emerald-600 to-teal-700" :
            activePlaylist?.cover || "";
  const playlistTotalTracks =
    selectedPlaylistId === "liked"
      ? likedSongsCount
      : activePlaylist
        ? getPlaylistTrackCount(activePlaylist)
        : playlistTracks.length;
  const isCompiledVirtualPlaylist = selectedPlaylistId === "all_my" || selectedPlaylistId === "all_followed" || selectedPlaylistId === "all_songs";
  const isYours = (selectedPlaylistId === "liked" || activePlaylist?.owner === "yours") && selectedPlaylistId !== "all_my" && selectedPlaylistId !== "all_followed" && selectedPlaylistId !== "all_songs";
  const isEditable = !!activePlaylist && activePlaylist.owner === "yours";
  const canSortPlaylist = !!activePlaylist && activePlaylist.owner === "yours";
  const canReorderTracks = canSortPlaylist;
  const canReorderGroups = canSortPlaylist && (groupBy !== "none" || subGroupBy !== "none");
  const currentTrackOrder = trackOrders[currentPlaylistKey] ?? [];
  const orderedPlaylistTracks = canSortPlaylist && currentTrackOrder.length === playlistTracks.length
    ? applyTrackOrder(playlistTracks, currentTrackOrder)
    : playlistTracks;

  const duplicateTrackIds = React.useMemo(() => {
    const seen = new Set<string | number>();
    const dups = new Set<string | number>();
    for (const track of playlistTracks) {
      if (seen.has(track.id)) {
        dups.add(track.id);
      } else {
        seen.add(track.id);
      }
    }
    return dups;
  }, [playlistTracks]);

  const hasDuplicates = duplicateTrackIds.size > 0;

  const identicalRemovalCount = React.useMemo(() => {
    const seen = new Set<string>();
    let extras = 0;
    for (const track of playlistTracks) {
      const key = getExactSongKey(track);
      if (seen.has(key)) extras++;
      else seen.add(key);
    }
    return extras;
  }, [playlistTracks]);

  const hasIdenticalSongs = identicalRemovalCount > 0;

  const trackIndices = React.useMemo(() => {
    const map = new Map<Track, number>();
    orderedPlaylistTracks.forEach((t, i) => {
      map.set(t, i);
    });
    return map;
  }, [orderedPlaylistTracks]);

  const getCleanTrackKey = (t: Track): string => {
    const cleanTitle = (t.title || "")
      .split(" - ")[0]
      .replace(/[\(\[\{].*?[\)\]\}]/g, "")
      .trim()
      .toLowerCase();
    const firstArtist = (t.artist || "").split(",")[0].trim().toLowerCase();
    return `${cleanTitle}|${firstArtist}`;
  };

  const overlapTrackKeys = React.useMemo(() => {
    const counts = new Map<string, number>();
    playlistTracks.forEach(t => {
      const key = getCleanTrackKey(t);
      counts.set(key, (counts.get(key) || 0) + 1);
    });

    const keys = new Set<string>();
    playlistTracks.forEach(t => {
      const key = getCleanTrackKey(t);
      if ((counts.get(key) || 0) > 1) {
        keys.add(getTrackOrderKey(t));
        keys.add(String(t.id));
      }
    });
    return keys;
  }, [playlistTracks]);

  const isTrackOverlap = (t: Track): boolean => {
    return overlapTrackKeys.has(getTrackOrderKey(t)) || overlapTrackKeys.has(String(t.id));
  };

  const baseFullSortedTracks = React.useMemo(() => {
    if (orderedPlaylistTracks.length <= 1) return orderedPlaylistTracks;
    if (!sortKey) return orderedPlaylistTracks;

    return [...orderedPlaylistTracks].sort((a, b) => {
      const cmpVal = compareTracks(a, b, sortKey, sortDir);
      if (cmpVal !== 0) return cmpVal;
      const idxA = trackIndices.get(a) ?? 0;
      const idxB = trackIndices.get(b) ?? 0;
      return idxA - idxB;
    });
  }, [orderedPlaylistTracks, sortKey, sortDir, trackIndices]);

  const fullSortedTracks = React.useMemo(() => {
    const sortTrackGroup = (group: Track[], isOverlapGroup: boolean) => {
      if (group.length <= 1) return group;
      return [...group].sort((a, b) => {
        // If sorting overlap section and no column sort is set, group identical song versions side-by-side
        if (isOverlapGroup && !sortKey) {
          const keyA = getCleanTrackKey(a);
          const keyB = getCleanTrackKey(b);
          if (keyA !== keyB) {
            return keyA.localeCompare(keyB);
          }
        }
        // Sub-sort by active table sort key
        if (sortKey) {
          const cmpVal = compareTracks(a, b, sortKey, sortDir);
          if (cmpVal !== 0) return cmpVal;
        }
        // Fallback: preserve original track order index
        const idxA = trackIndices.get(a) ?? 0;
        const idxB = trackIndices.get(b) ?? 0;
        return idxA - idxB;
      });
    };

    if (!showOverlap) {
      return baseFullSortedTracks;
    }

    // Absolute 2-partition split: ALL overlap tracks strictly at top, ALL non-overlap tracks strictly below
    const overlapTracks: Track[] = [];
    const nonOverlapTracks: Track[] = [];

    for (const track of orderedPlaylistTracks) {
      if (isTrackOverlap(track)) {
        overlapTracks.push(track);
      } else {
        nonOverlapTracks.push(track);
      }
    }

    const sortedOverlap = sortTrackGroup(overlapTracks, true);
    const sortedNonOverlap = sortTrackGroup(nonOverlapTracks, false);

    return [...sortedOverlap, ...sortedNonOverlap];
  }, [orderedPlaylistTracks, baseFullSortedTracks, showOverlap, overlapTrackKeys, sortKey, sortDir, trackIndices]);

  const filtered = React.useMemo(() => {
    let tracks = fullSortedTracks;
    if (search.trim() !== "") {
      const q = search.toLowerCase();
      tracks = tracks.filter((t) => {
        if (!t) return false;
        const title = (t.title || "").toLowerCase();
        const artist = (t.artist || "").toLowerCase();
        const album = (t.album || "").toLowerCase();
        const genre = (t.genre || "").toLowerCase();
        return title.includes(q) || artist.includes(q) || album.includes(q) || genre.includes(q);
      });
    }
    return tracks;
  }, [fullSortedTracks, search]);

  const flatSortedTracks = filtered;

  interface GroupedData {
    label: string;
    key: string;
    tracksCount: number;
    subGroups: {
      label: string;
      key: string;
      tracks: Track[];
    }[];
  }

  const createGroupedData = React.useCallback((tracksToGroup: Track[]): GroupedData[] => {
    if (groupBy === "none") return [];

    const getGroupValue = (t: Track, field: GroupBy): string => {
      if (field === "artist") return t.artist ? t.artist.split(",")[0].trim() : "Unknown Artist";
      if (field === "firstArtist") return t.artist ? t.artist.split(",")[0].trim() : "Unknown Artist";
      if (field === "album") return t.album || "Unknown Album";
      if (field === "genre") return t.genre || "Unknown Genre";
      if (field === "firstGenre") return t.genre ? t.genre.split(",")[0].trim() : "Unknown Genre";
      if (field === "releaseYear") return String(t.releaseYear || "Unknown Year");
      return "";
    };

    const parentMap = new Map<string, Track[]>();
    for (const t of tracksToGroup) {
      const val = getGroupValue(t, groupBy);
      if (!parentMap.has(val)) parentMap.set(val, []);
      parentMap.get(val)!.push(t);
    }

    const parentEntries = Array.from(parentMap.entries());
    parentEntries.sort((a, b) => {
      return compareGroups(a[0], a[1], b[0], b[1], groupBy, groupBySortKey, groupByDir, trackIndices);
    });

    const result: GroupedData[] = [];
    for (const [parentLabel, parentTracks] of parentEntries) {
      const parentKey = `${groupBy}:${parentLabel}`;
      let subGroupsList: GroupedData["subGroups"] = [];

      if (subGroupBy !== "none" && subGroupBy !== groupBy) {
        const subMap = new Map<string, Track[]>();
        for (const t of parentTracks) {
          const val = getGroupValue(t, subGroupBy);
          if (!subMap.has(val)) subMap.set(val, []);
          subMap.get(val)!.push(t);
        }

        const subEntries = Array.from(subMap.entries());
        subEntries.sort((a, b) => {
          return compareGroups(a[0], a[1], b[0], b[1], subGroupBy, subGroupBySortKey, subGroupByDir, trackIndices);
        });

        subGroupsList = subEntries.map(([subLabel, subTracks]) => {
          const sortedSubTracks = [...subTracks];
          if (sortKey) {
            sortedSubTracks.sort((a, b) => {
              const cmpVal = compareTracks(a, b, sortKey, sortDir);
              if (cmpVal !== 0) return cmpVal;
              const idxA = trackIndices.get(a) ?? 0;
              const idxB = trackIndices.get(b) ?? 0;
              return idxA - idxB;
            });
          }
          return {
            label: subLabel,
            key: `${parentKey}|${subGroupBy}:${subLabel}`,
            tracks: sortedSubTracks
          };
        });
      } else {
        const sortedParentTracks = [...parentTracks];
        if (sortKey) {
          sortedParentTracks.sort((a, b) => {
            const cmpVal = compareTracks(a, b, sortKey, sortDir);
            if (cmpVal !== 0) return cmpVal;
            const idxA = trackIndices.get(a) ?? 0;
            const idxB = trackIndices.get(b) ?? 0;
            return idxA - idxB;
          });
        }
        subGroupsList = [{
          label: "",
          key: `${parentKey}|sub:none`,
          tracks: sortedParentTracks
        }];
      }

      result.push({
        label: parentLabel,
        key: parentKey,
        tracksCount: parentTracks.length,
        subGroups: subGroupsList
      });
    }

    return result;
  }, [groupBy, groupByDir, groupBySortKey, subGroupBy, subGroupByDir, subGroupBySortKey, sortKey, sortDir, trackIndices]);

  const fullGroupedData = React.useMemo(() => {
    return createGroupedData(baseFullSortedTracks);
  }, [createGroupedData, baseFullSortedTracks]);

  const groupedData: GroupedData[] = React.useMemo(() => {
    return createGroupedData(filtered);
  }, [createGroupedData, filtered]);

  const playSequence = React.useMemo(() => {
    if (groupBy === "none") return flatSortedTracks;
    return groupedData.flatMap(g => g.subGroups.flatMap(sg => sg.tracks));
  }, [flatSortedTracks, groupedData, groupBy]);

  const sorted = playSequence;

  const sortedPlaylistTracks = React.useMemo(() => {
    if (groupBy === "none") return baseFullSortedTracks;
    return fullGroupedData.flatMap(g => g.subGroups.flatMap(sg => sg.tracks));
  }, [groupBy, baseFullSortedTracks, fullGroupedData]);

  const targetTrackOrder = sortedPlaylistTracks.map(getTrackOrderKey);
  const initialTrackOrder = playlistTracks.map(getTrackOrderKey);
  const hasUnsavedTrackOrder = canSortPlaylist && playlistTracks.length > 0 && !sameTrackOrder(targetTrackOrder, initialTrackOrder);

  const isFiltered = showOverlap || search.trim() !== "";
  const displayedTrackCount = playSequence.length;

  const playlistCountLabel =
    isFiltered
      ? `${displayedTrackCount.toLocaleString()} / ${playlistTotalTracks.toLocaleString()} tracks`
      : typeof playlistTotalTracks === "number" && playlistTotalTracks >= 0 && !isCompiledVirtualPlaylist
        ? `${playlistTracks.length.toLocaleString()} / ${playlistTotalTracks.toLocaleString()} tracks`
        : `${playlistTracks.length.toLocaleString()} tracks`;

  // Reset visible row count whenever playlist or sort changes
  useEffect(() => {
    setVisibleRowCount(LAZY_ROW_STEP);
  }, [selectedPlaylistId, sortKey, sortDir, groupBy, search, showOverlap]);

  // Reset sort, filters, and custom drag order when selected playlist changes so Spotify's authentic live sequence is shown
  useEffect(() => {
    setSortKey(null);
    setShowOverlap(false);
    setTrackOrders({});
  }, [selectedPlaylistId]);

  // IntersectionObserver to load more rows when sentinel is visible
  useEffect(() => {
    const sentinel = lazyTriggerRef.current;
    const root = tableScrollRef.current || null;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setVisibleRowCount(prev => prev + LAZY_ROW_STEP);
          if (hasMoreTracks && onLoadMoreTracks) {
            onLoadMoreTracks();
          }
        }
      },
      { root, rootMargin: "200px", threshold: 0 }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [lazyTriggerRef.current, tableScrollRef.current, hasMoreTracks, onLoadMoreTracks]);

  // When searching, sorting, grouping, or checking song overlap is active, automatically ensure all remaining playlist pages are fetched
  useEffect(() => {
    if (hasMoreTracks && onEnsureAllTracksLoaded) {
      if (showOverlap || search.trim() !== "" || sortKey !== null || groupBy !== "none" || subGroupBy !== "none") {
        onEnsureAllTracksLoaded();
      }
    }
  }, [showOverlap, search, sortKey, groupBy, subGroupBy, hasMoreTracks, onEnsureAllTracksLoaded]);

  // Save workspace preferences when they change
  useEffect(() => {
    PreferenceUpdaters.setWorkspaceSort(sortKey, sortDir);
  }, [sortKey, sortDir]);

  useEffect(() => {
    PreferenceUpdaters.setWorkspaceGroupBy(groupBy, groupByDir, groupBySortKey);
  }, [groupBy, groupByDir, groupBySortKey]);

  useEffect(() => {
    PreferenceUpdaters.setWorkspaceSubGroupBy(subGroupBy, subGroupByDir, subGroupBySortKey);
  }, [subGroupBy, subGroupByDir, subGroupBySortKey]);

  useEffect(() => {
    PreferenceUpdaters.setWorkspaceColumns(columnOrder, Array.from(visibleCols));
  }, [columnOrder, visibleCols]);

  useEffect(() => {
    if (!columnsOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-cols-dropdown]") && !target.closest("[data-cols-menu]")) {
        setColumnsOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [columnsOpen]);

  useEffect(() => {
    if (!groupByOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-groupby-dropdown]") && !target.closest("[data-groupby-menu]")) {
        setGroupByOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [groupByOpen]);

  useEffect(() => {
    if (!subGroupByOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-subgroupby-dropdown]") && !target.closest("[data-subgroupby-menu]")) {
        setSubGroupByOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [subGroupByOpen]);

  useEffect(() => {
    if (!playlistFlyoutOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-playlist-flyout]") && !target.closest("[data-playlist-menu]")) {
        setPlaylistFlyoutOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [playlistFlyoutOpen]);

  const toggleColVisibility = (id: ColId) => {
    if (groupBy !== "none" && groupBy === id) return;
    setVisibleCols(prev => {
      const next = new Set(prev);
      if (next.has(id) && next.size === 1) return prev;
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const handleColDragStart = (id: ColId) => { dragColRef.current = id; };
  const handleColDragEnter = (id: ColId) => { dragOverColRef.current = id; };
  const handleColDragEnd = () => {
    const from = dragColRef.current;
    const to = dragOverColRef.current;
    if (!from || !to || from === to) return;
    setColumnOrder(prev => {
      const next = [...prev];
      const fi = next.indexOf(from);
      const ti = next.indexOf(to);
      next.splice(fi, 1);
      next.splice(ti, 0, from);
      return next;
    });
    dragColRef.current = null;
    dragOverColRef.current = null;
  };

  const toggleSort = (key: SortKey) => {
    if (!key) return;

    if (sortKey === key) {
      if (sortDir === "asc") {
        setSortDir("desc");
      } else {
        setSortKey(null);
      }
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const handleSavePlaylistOrder = async () => {
    if (hasMoreTracks) {
      toast.info("Please wait while all playlist tracks finish loading before saving sequence...");
      if (onEnsureAllTracksLoaded) {
        onEnsureAllTracksLoaded();
      }
      return;
    }

    if (!canSortPlaylist || !hasUnsavedTrackOrder || targetTrackOrder.length === 0) return;

    setIsSavingTrackOrder(true);
    setSortingProgress(0);
    try {
      const snapshotId = await getPlaylistSnapshotId(selectedPlaylistId);
      await reorderPlaylistTracks(
        selectedPlaylistId,
        initialTrackOrder,
        targetTrackOrder,
        snapshotId,
        (progress) => setSortingProgress(progress)
      );

      // Update playlistTracks locally to match the new saved order
      setPlaylistTracks(prev => {
        const trackMap = new Map(prev.map(t => [getTrackOrderKey(t), t] as const));
        return targetTrackOrder.map(id => trackMap.get(id)).filter(Boolean) as Track[];
      });

      // Also update trackOrders to match the new order (so that sameTrackOrder will be true and save button disables)
      setTrackOrders(prev => ({
        ...prev,
        [currentPlaylistKey]: targetTrackOrder,
      }));

      // If we sorted by column, we should clear the column sort so the visual layout matches the new default order
      if (sortKey !== null) {
        setSortKey(null);
      }

      toast.success("Playlist sequence saved to Spotify.");
    } catch (err) {
      console.error(err);
      toast.error("Failed to save playlist sequence.");
    } finally {
      setIsSavingTrackOrder(false);
      setSortingProgress(null);
    }
  };

  const toggleRow = (rowKey: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(rowKey) ? next.delete(rowKey) : next.add(rowKey);
      return next;
    });
  };

  const handleRowClick = (e: React.MouseEvent, rowKey: string) => {
    // compute index in the currently visible sorted list
    const idx = playSequence.findIndex(t => getTrackOrderKey(t) === rowKey);

    if (e.shiftKey && lastClickedIndexRef.current !== null && idx !== -1) {
      const anchorTrack = playSequence[lastClickedIndexRef.current];
      const anchorSelected = anchorTrack ? selected.has(getTrackOrderKey(anchorTrack)) : false;

      const start = Math.min(lastClickedIndexRef.current, idx);
      const end = Math.max(lastClickedIndexRef.current, idx);
      const keysInRange = playSequence.slice(start, end + 1).map(getTrackOrderKey);

      setSelected(prev => {
        const next = new Set(prev);
        keysInRange.forEach(trackKey => {
          if (anchorSelected) {
            next.add(trackKey);
          } else {
            next.delete(trackKey);
          }
        });
        return next;
      });
    } else if (e.ctrlKey || e.metaKey) {
      // ctrl/cmd click -> toggle single
      toggleRow(rowKey);
    } else {
      // simple click -> toggle single (preserve existing behavior)
      toggleRow(rowKey);
    }

    lastClickedIndexRef.current = idx !== -1 ? idx : lastClickedIndexRef.current;
  };

  const toggleAll = () => {
    if (selected.size === playSequence.length) setSelected(new Set());
    else setSelected(new Set(playSequence.map(getTrackOrderKey)));
  };

  const getSelectedTracks = () => playlistTracks.filter(t => selected.has(getTrackOrderKey(t)));

  const toggleGroup = (label: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      next.has(label) ? next.delete(label) : next.add(label);
      return next;
    });
  };



  const handleAddToPlaylist = async (destPlaylistId: string | number) => {
    const selectedTracks = getSelectedTracks();
    const selectedIds = selectedTracks.map(t => t.id);
    const uris = selectedIds.map(id => `spotify:track:${id}`);
    try {
      await addTracksToPlaylist(destPlaylistId, uris);
      toast.success(`Successfully added ${selectedIds.length} track(s) to playlist.`);
      setPlaylistFlyoutOpen(false);
      setSelected(new Set());

      // Update playlists state to increment the tracks count
      setPlaylists(prevPlaylists =>
        prevPlaylists.map(pl => {
          if (String(pl.id) === String(destPlaylistId)) {
            const currentCount = getPlaylistTrackCount(pl);
            return {
              ...pl,
              tracks: currentCount + selectedIds.length
            };
          }
          return pl;
        })
      );
    } catch (err) {
      console.error(err);
      toast.error("Failed to add tracks. Make sure you own the destination playlist.");
    }
  };

  const handleCreatePlaylist = () => {
    const selectedTracks = getSelectedTracks();
    setCreateModalTrackUris(selectedTracks.map(t => `spotify:track:${t.id}`));
    setPlaylistFlyoutOpen(false);
    setIsCreateModalOpen(true);
  };

  const handleDelete = async () => {
    const selectedEntries = playlistTracks
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => selected.has(getTrackOrderKey(track)));
    if (selectedEntries.length === 0) return;
    const selectedIds = selectedEntries.map(({ track }) => track.id);
    try {
      if (selectedPlaylistId === "liked") {
        const uris = [...new Set(selectedIds.map(id => `spotify:track:${id}`))];
        await removeTracksFromPlaylist(selectedPlaylistId, uris);
      } else {
        const toRemove = selectedEntries
          .map(({ track, index }) => ({ uri: `spotify:track:${track.id}`, position: index }))
          .sort((a, b) => b.position - a.position);

        let currentSnapshotId = await getPlaylistSnapshotId(selectedPlaylistId);
        const batchSize = 100;
        for (let i = 0; i < toRemove.length; i += batchSize) {
          const batch = toRemove.slice(i, i + batchSize);
          const uriToPositionsMap = new Map<string, number[]>();
          for (const item of batch) {
            const positions = uriToPositionsMap.get(item.uri) ?? [];
            positions.push(item.position);
            uriToPositionsMap.set(item.uri, positions);
          }
          const tracksPayload = Array.from(uriToPositionsMap.entries()).map(([uri, positions]) => ({
            uri,
            positions,
          }));
          const newSnapshotId = await removePlaylistTracksByPosition(
            selectedPlaylistId,
            tracksPayload,
            currentSnapshotId
          );
          if (newSnapshotId) currentSnapshotId = newSnapshotId;
        }
      }
      setPlaylistTracks(prev => prev.filter(t => !selected.has(getTrackOrderKey(t))));
      setTrackOrders(prev => {
        const nextOrder = prev[currentPlaylistKey] ?? [];
        return {
          ...prev,
          [currentPlaylistKey]: nextOrder.filter(trackId => !selected.has(String(trackId))),
        };
      });
      if (selectedPlaylistId === "liked") {
        setLikedSongsCount(c => Math.max(0, c - selectedIds.length));
      } else {
        // Update playlists state to decrement the tracks count
        setPlaylists(prevPlaylists =>
          prevPlaylists.map(pl => {
            if (String(pl.id) === String(selectedPlaylistId)) {
              const currentCount = getPlaylistTrackCount(pl);
              return {
                ...pl,
                tracks: Math.max(0, currentCount - selectedIds.length)
              };
            }
            return pl;
          })
        );
      }
      toast.success(`Successfully removed ${selectedIds.length} track(s) from this playlist.`);
      setSelected(new Set());
    } catch (err) {
      console.error(err);
      toast.error("Failed to remove tracks. You can only remove tracks from playlists you own.");
    }
  };

  const handleRemoveDuplicates = async () => {
    if (!hasDuplicates || isRemovingDuplicates) return;

    if (!confirm("Are you sure you want to remove all duplicate tracks from this playlist? This will keep the first occurrence of each song and delete the rest.")) {
      return;
    }

    setIsRemovingDuplicates(true);
    try {
      const seenIds = new Set<string | number>();
      const duplicatesToRemove: { uri: string; position: number }[] = [];

      playlistTracks.forEach((track, index) => {
        if (seenIds.has(track.id)) {
          duplicatesToRemove.push({
            uri: `spotify:track:${track.id}`,
            position: index,
          });
        } else {
          seenIds.add(track.id);
        }
      });

      if (duplicatesToRemove.length === 0) {
        toast.info("No duplicates found to remove.");
        return;
      }

      // Sort duplicates to remove by position in descending order.
      duplicatesToRemove.sort((a, b) => b.position - a.position);

      let currentSnapshotId = await getPlaylistSnapshotId(selectedPlaylistId);
      const batchSize = 100;

      for (let i = 0; i < duplicatesToRemove.length; i += batchSize) {
        const batch = duplicatesToRemove.slice(i, i + batchSize);
        const uriToPositionsMap = new Map<string, number[]>();
        for (const item of batch) {
          if (!uriToPositionsMap.has(item.uri)) {
            uriToPositionsMap.set(item.uri, []);
          }
          uriToPositionsMap.get(item.uri)!.push(item.position);
        }

        const tracksPayload = Array.from(uriToPositionsMap.entries()).map(([uri, positions]) => ({
          uri,
          positions,
        }));

        const newSnapshotId = await removePlaylistTracksByPosition(
          selectedPlaylistId,
          tracksPayload,
          currentSnapshotId
        );

        if (newSnapshotId) {
          currentSnapshotId = newSnapshotId;
        }
      }

      // Update local state
      const localSeen = new Set<string | number>();
      const dedupedTracks = playlistTracks.filter(t => {
        if (localSeen.has(t.id)) return false;
        localSeen.add(t.id);
        return true;
      });

      setPlaylistTracks(dedupedTracks);

      setTrackOrders(prev => {
        const nextOrder = prev[currentPlaylistKey] ?? [];
        const updatedOrder = nextOrder.filter(key => {
          return dedupedTracks.some(t => getTrackOrderKey(t) === key);
        });
        return {
          ...prev,
          [currentPlaylistKey]: updatedOrder,
        };
      });

      setPlaylists(prevPlaylists =>
        prevPlaylists.map(pl => {
          if (String(pl.id) === String(selectedPlaylistId)) {
            return {
              ...pl,
              tracks: dedupedTracks.length
            };
          }
          return pl;
        })
      );

      if (selectedPlaylistId === "liked") {
        setLikedSongsCount(dedupedTracks.length);
      }

      toast.success(`Successfully removed ${duplicatesToRemove.length} duplicate track(s).`);
    } catch (err) {
      console.error(err);
      toast.error("Failed to remove duplicate tracks. Make sure you own the playlist.");
    } finally {
      setIsRemovingDuplicates(false);
    }
  };

  const handleRemoveIdenticalSongs = async () => {
    if (!hasIdenticalSongs || isRemovingIdentical || !isYours) return;

    if (hasMoreTracks || loadingTracks) {
      toast.info("Please wait until every track has loaded before removing identical songs.");
      if (onEnsureAllTracksLoaded) onEnsureAllTracksLoaded();
      return;
    }

    if (hasUnsavedTrackOrder) {
      toast.info("Save the playlist order before removing identical songs.");
      return;
    }

    if (!confirm(`Remove ${identicalRemovalCount} song${identicalRemovalCount === 1 ? "" : "s"} that share an exact title and artist credit? The first occurrence of each song will be kept.`)) {
      return;
    }

    setIsRemovingIdentical(true);
    try {
      const seenKeys = new Set<string>();
      const keptUris = new Set<string>();
      const toRemove: { uri: string; position: number; orderKey: string }[] = [];

      playlistTracks.forEach((track, index) => {
        const key = getExactSongKey(track);
        const uri = `spotify:track:${track.id}`;
        if (seenKeys.has(key)) {
          toRemove.push({ uri, position: index, orderKey: getTrackOrderKey(track) });
        } else {
          seenKeys.add(key);
          keptUris.add(uri);
        }
      });

      if (toRemove.length === 0) {
        toast.info("No identical songs found to remove.");
        return;
      }

      if (selectedPlaylistId === "liked") {
        const uris = [...new Set(toRemove.map(item => item.uri))].filter(uri => !keptUris.has(uri));
        const batchSize = 50;
        for (let i = 0; i < uris.length; i += batchSize) {
          await removeTracksFromPlaylist(selectedPlaylistId, uris.slice(i, i + batchSize));
        }
      } else {
        const sorted = [...toRemove].sort((a, b) => b.position - a.position);
        let currentSnapshotId = await getPlaylistSnapshotId(selectedPlaylistId);
        const batchSize = 100;

        for (let i = 0; i < sorted.length; i += batchSize) {
          const batch = sorted.slice(i, i + batchSize);
          const uriToPositionsMap = new Map<string, number[]>();
          for (const item of batch) {
            const positions = uriToPositionsMap.get(item.uri) ?? [];
            positions.push(item.position);
            uriToPositionsMap.set(item.uri, positions);
          }

          const tracksPayload = Array.from(uriToPositionsMap.entries()).map(([uri, positions]) => ({
            uri,
            positions,
          }));

          const newSnapshotId = await removePlaylistTracksByPosition(
            selectedPlaylistId,
            tracksPayload,
            currentSnapshotId
          );

          if (newSnapshotId) currentSnapshotId = newSnapshotId;
        }
      }

      const localSeen = new Set<string>();
      const keptTracks = playlistTracks.filter(track => {
        const key = getExactSongKey(track);
        if (localSeen.has(key)) return false;
        localSeen.add(key);
        return true;
      });
      const removedOrderKeys = new Set(toRemove.map(item => item.orderKey));

      setPlaylistTracks(keptTracks);
      setTrackOrders(prev => {
        const nextOrder = prev[currentPlaylistKey] ?? [];
        return {
          ...prev,
          [currentPlaylistKey]: nextOrder.filter(key => keptTracks.some(track => getTrackOrderKey(track) === key)),
        };
      });
      setSelected(prev => {
        const next = new Set(prev);
        removedOrderKeys.forEach(key => next.delete(key));
        return next;
      });
      setPlaylists(prevPlaylists =>
        prevPlaylists.map(pl => {
          if (String(pl.id) === String(selectedPlaylistId)) {
            return { ...pl, tracks: keptTracks.length };
          }
          return pl;
        })
      );
      if (selectedPlaylistId === "liked") {
        setLikedSongsCount(keptTracks.length);
      }

      toast.success(`Removed ${toRemove.length} identical song${toRemove.length === 1 ? "" : "s"}.`);
    } catch (err) {
      console.error(err);
      toast.error("Failed to remove identical songs. You can only edit playlists you own.");
    } finally {
      setIsRemovingIdentical(false);
    }
  };

  const handleTrackDragStart = (trackId: string | number) => {
    if (!canReorderTracks) return;
    trackDragItemRef.current = String(trackId);
  };

  const handleTrackDragEnter = (trackId: string | number) => {
    if (!canReorderTracks) return;
    trackDragOverRef.current = String(trackId);
  };

  const handleTrackDragEnd = () => {
    const draggedId = trackDragItemRef.current;
    const targetId = trackDragOverRef.current;

    if (!draggedId || !targetId || draggedId === targetId) {
      trackDragItemRef.current = null;
      trackDragOverRef.current = null;
      return;
    }

    const nextOrder = orderedPlaylistTracks.map(getTrackOrderKey);
    const draggedIndex = nextOrder.indexOf(draggedId);
    const targetIndex = nextOrder.indexOf(targetId);

    if (draggedIndex !== -1 && targetIndex !== -1) {
      nextOrder.splice(draggedIndex, 1);
      nextOrder.splice(targetIndex, 0, draggedId);
      setTrackOrders(prev => ({
        ...prev,
        [currentPlaylistKey]: nextOrder,
      }));
      setSortKey(null); // Override active flat sort with custom order
    }

    trackDragItemRef.current = null;
    trackDragOverRef.current = null;
  };

  const handleGroupDragStart = (_e: React.DragEvent, groupKey: string) => {
    if (!canReorderGroups) return;
    groupDragItemRef.current = groupKey;
  };

  const handleGroupDragEnter = (groupKey: string) => {
    if (!canReorderGroups) return;
    groupDragOverRef.current = groupKey;
  };

  const handleGroupDragEnd = () => {
    const draggedKey = groupDragItemRef.current;
    const targetKey = groupDragOverRef.current;

    if (!draggedKey || !targetKey || draggedKey === targetKey) {
      groupDragItemRef.current = null;
      groupDragOverRef.current = null;
      return;
    }

    const trackBelongsToGroup = (track: Track, keyStr: string) => {
      const parts = keyStr.split("|");
      return parts.every(part => {
        const [field, val] = part.split(":");
        const getGroupValue = (t: Track, f: string): string => {
          if (f === "artist") return t.artist ? t.artist.split(",")[0].trim() : "Unknown Artist";
          if (f === "firstArtist") return t.artist ? t.artist.split(",")[0].trim() : "Unknown Artist";
          if (f === "album") return t.album || "Unknown Album";
          if (f === "genre") return t.genre || "Unknown Genre";
          if (f === "firstGenre") return t.genre ? t.genre.split(",")[0].trim() : "Unknown Genre";
          if (f === "releaseYear") return String(t.releaseYear || "Unknown Year");
          return "";
        };
        return getGroupValue(track, field) === val;
      });
    };

    const draggedTracks = playlistTracks.filter(t => trackBelongsToGroup(t, draggedKey));
    const draggedTrackKeys = draggedTracks.map(getTrackOrderKey);

    const targetTracks = playlistTracks.filter(t => trackBelongsToGroup(t, targetKey));
    const targetTrackKeys = targetTracks.map(getTrackOrderKey);

    if (draggedTrackKeys.length > 0 && targetTrackKeys.length > 0) {
      const nextOrder = orderedPlaylistTracks.map(getTrackOrderKey);
      const filteredOrder = nextOrder.filter(k => !draggedTrackKeys.includes(k));
      const targetIndex = filteredOrder.indexOf(targetTrackKeys[0]);

      if (targetIndex !== -1) {
        filteredOrder.splice(targetIndex, 0, ...draggedTrackKeys);
        setTrackOrders(prev => ({
          ...prev,
          [currentPlaylistKey]: filteredOrder,
        }));
        setSortKey(null); // Override active flat sort with custom order
        if (draggedKey.includes("|")) {
          setSubGroupBySortKey("custom");
        } else {
          setGroupBySortKey("custom");
        }
      }
    }

    groupDragItemRef.current = null;
    groupDragOverRef.current = null;
  };



  const ColHeader = ({ col, label }: { col: ColId; label: string }) => {
    const centered = isColCentered(col);
    return (
      <th
        draggable
        onDragStart={() => handleColDragStart(col)}
        onDragEnter={() => handleColDragEnter(col)}
        onDragEnd={handleColDragEnd}
        onDragOver={(e) => e.preventDefault()}
        className={`p-0 select-none text-[10px] font-semibold uppercase tracking-widest text-[#B3B3B3] cursor-move ${colMinWidths[col] || ""} ${centered ? "text-center" : "text-left"}`}
      >
        <button
          type="button"
          onClick={() => toggleSort(col as SortKey)}
          className={`group w-full h-full px-3 py-3 flex items-center gap-1 cursor-pointer transition-colors ${colMinWidths[col] || ""} ${centered ? "justify-center" : "justify-start text-left"} ${sortKey === col ? "text-white" : "text-[#B3B3B3] hover:text-white"}`}
        >
          {col === "energy" ? "Energy" : col === "bpm" ? "BPM" : label}
          {sortKey === col
            ? sortDir === "asc" ? <ChevronDown size={11} className="text-[#1DB954] rotate-180 shrink-0" /> : <ChevronDown size={11} className="text-[#1DB954] shrink-0" />
            : <ChevronDown size={11} className="opacity-0 group-hover:opacity-40 transition-opacity shrink-0" />}
        </button>
      </th>
    );
  };

  const getGroupSortDirLabel = (sortKey: string, dir: SortDir, field: GroupBy) => {
    if (sortKey === "name") {
      if (field === "releaseYear") {
        return dir === "asc" ? "Oldest" : "Newest";
      }
      return dir === "asc" ? "A-Z" : "Z-A";
    }
    if (sortKey === "count") {
      return dir === "asc" ? "Least Tracks" : "Most Tracks";
    }
    if (sortKey === "popularity") {
      return dir === "asc" ? "Least Popular" : "Most Popular";
    }
    if (sortKey === "releaseDate" || sortKey === "dateAdded") {
      return dir === "asc" ? "Oldest" : "Newest";
    }
    if (sortKey === "duration") {
      return dir === "asc" ? "Shortest" : "Longest";
    }
    if (sortKey === "bpm") {
      return dir === "asc" ? "Slowest" : "Fastest";
    }
    return dir === "asc" ? "Lowest" : "Highest";
  };

  const getGroupHeaderLabel = (field: GroupBy, sortKey: string, dir: SortDir) => {
    if (field === "none") return "None";
    const fieldLabel = GROUP_BY_LABELS[field];
    if (sortKey === "custom") {
      const dirLabel = getGroupSortDirLabel(sortKey, dir, field);
      return `${fieldLabel} (${dirLabel})`;
    }
    const sortKeyLabel = GROUP_SORT_OPTIONS_ALL.find((o: { id: string; label: string }) => o.id === sortKey)?.label || sortKey;
    const dirLabel = getGroupSortDirLabel(sortKey, dir, field);
    if (sortKey === "name") {
      return `${fieldLabel} (${dirLabel})`;
    }
    return `${fieldLabel} (by ${sortKeyLabel}: ${dirLabel})`;
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#121212] overflow-hidden" style={{ fontFamily: "'Inter', system-ui, sans-serif" }}>
      {/* Header */}
      <div className="bg-gradient-to-b from-[#2a1a4e] to-[#121212] px-4 md:px-8 pt-4 md:pt-8 pb-5 md:pb-6 shrink-0 flex flex-col gap-4">
        {/* Mobile top-bar */}
        <div className="md:hidden flex items-center justify-between">
          <button
            onClick={onToggleMobileSidebar}
            className="p-1 -ml-1 text-[#B3B3B3] hover:text-white transition-colors cursor-pointer shrink-0"
            aria-label="Open menu"
          >
            <Menu size={20} />
          </button>
          <span className="text-white/60 font-semibold text-[13px]">Library</span>
          <div className="w-6" />
        </div>
        <div className="flex items-end gap-4 md:gap-6">
          <div
            className="w-[80px] h-[80px] md:w-[100px] md:h-[100px] rounded-lg flex items-center justify-center shadow-2xl shrink-0 overflow-hidden bg-[#282828] relative"
          >
            {selectedPlaylistId === "liked" ? (
              <div className="w-full h-full bg-gradient-to-br from-[#450af5] to-[#8134af] flex items-center justify-center">
                <Heart size={36} className="text-white fill-white" />
              </div>
            ) : selectedPlaylistId === "all_my" ? (
              <div className="w-full h-full bg-gradient-to-br from-blue-600 to-indigo-700 flex items-center justify-center">
                <ListMusic size={36} className="text-white" />
              </div>
            ) : selectedPlaylistId === "all_followed" ? (
              <div className="w-full h-full bg-gradient-to-br from-purple-600 to-violet-700 flex items-center justify-center">
                <RadioTower size={36} className="text-white" />
              </div>
            ) : selectedPlaylistId === "all_songs" ? (
              <div className="w-full h-full bg-gradient-to-br from-emerald-600 to-teal-700 flex items-center justify-center">
                <Music2 size={36} className="text-white" />
              </div>
            ) : isUrlOrData(playlistCover) ? (
              <img src={playlistCover} className="w-full h-full object-cover" alt="" />
            ) : (
              <div className={`w-full h-full ${playlistCover} flex items-center justify-center`}>
                <Zap size={36} className="text-white/80" />
              </div>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div className="mb-1">
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] md:text-[11px] font-bold uppercase tracking-widest text-[#B3B3B3]">Playlist</p>
              </div>
              <h1 className="text-white text-[20px] md:text-[32px] font-extrabold leading-none mt-1 mb-1 truncate">{playlistName}</h1>
              <p className="text-[#B3B3B3] text-[12px] md:text-[13px] hidden sm:block truncate max-w-xl">{playlistDesc}</p>
            </div>
            <div className="flex items-center gap-2 md:gap-4 text-[11px] md:text-[13px] flex-wrap">
              <span className="text-white font-semibold flex items-center gap-2">
                {playlistCountLabel}
                {(typeof playlistTotalTracks === "number" || isCompiledVirtualPlaylist) && (
                  <button
                    type="button"
                    onClick={onForceCompleteFetch}
                    disabled={loadingTracks}
                    title={isCompiledVirtualPlaylist ? "Refresh compiled playlist tracks from Spotify" : "Fetch complete playlist data from Spotify"}
                    className={`inline-flex h-5 w-5 items-center justify-center rounded-full border p-0 leading-none transition-colors ${loadingTracks ? "cursor-not-allowed border-white/10 text-[#535353]" : "border-white/20 text-[#B3B3B3] hover:text-white hover:border-white/40"}`}
                  >
                    <RefreshCw size={10} className={loadingTracks ? "animate-spin" : ""} />
                  </button>
                )}
                {loadingTracks && (
                  <span className="flex items-center gap-1.5 text-[11px] text-[#1DB954] font-medium bg-[#1DB954]/10 border border-[#1DB954]/20 px-2 py-0.5 rounded-full animate-pulse select-none" title="Streaming tracks in real-time">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#1DB954]" />
                    Loading {Math.round(loadingTracksProgress)}%
                  </span>
                )}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Responsive Toolbar */}
      <div className="flex flex-col gap-3 px-4 md:px-8 py-3 border-b border-[#282828] bg-[#121212] shrink-0 overflow-visible lg:flex-row lg:items-center lg:justify-between">
        {/* Left Side: Playback & Playlist Management */}
        <div className="flex items-center gap-2 md:gap-3 flex-wrap shrink-0">
          <button
            onClick={() => {
              if (playlistTracks.length > 0) {
                playTrackSequence(playSequence, 0)
                  .catch(() => toast.error("Could not play playlist. Is Spotify open on an active device?"));
                if (setPlayingPlaylistId) setPlayingPlaylistId(selectedPlaylistId);
              }
            }}
            className="w-10 h-10 bg-[#1DB954] hover:bg-[#1ed760] hover:scale-105 active:scale-95 rounded-full flex items-center justify-center transition-all duration-200 shadow-md shadow-[#1DB954]/25 hover:shadow-[#1DB954]/40 cursor-pointer shrink-0 mr-1"
          >
            <Play size={18} className="text-black fill-black ml-0.5" />
          </button>

          {(isYours || isEditable || selected.size > 0) && (
            <div className="flex flex-wrap items-center bg-[#282828] border border-[#3e3e3e]/80 rounded-2xl sm:rounded-full p-0.5 shadow-md animate-in fade-in duration-200">
              {isYours && (
                <button
                  onClick={handleSavePlaylistOrder}
                  disabled={!canSortPlaylist || !hasUnsavedTrackOrder || targetTrackOrder.length === 0 || isSavingTrackOrder}
                  title={!canSortPlaylist
                    ? "Only playlists you own can be saved back to Spotify"
                    : isSavingTrackOrder
                      ? "Sorting playlist..."
                      : !hasUnsavedTrackOrder
                        ? "Playlist sequence is already in sync"
                        : "Save the current track order to Spotify"}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap ${isSavingTrackOrder
                    ? "bg-[#1DB954] text-black cursor-wait"
                    : hasUnsavedTrackOrder
                      ? "text-[#1DB954] hover:bg-[#1DB954]/10 cursor-pointer font-bold"
                      : "text-[#535353] cursor-not-allowed"
                    }`}
                >
                  <RefreshCw size={12} className={isSavingTrackOrder ? "animate-spin text-black" : ""} />
                  <span>{isSavingTrackOrder ? `Saving ${sortingProgress !== null ? `(${Math.round(sortingProgress)}%)` : "..."}` : "Save Sort"}</span>
                </button>
              )}

              {isYours && isEditable && <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />}

              {isEditable && (
                <button
                  type="button"
                  onClick={() => setIsEditModalOpen(true)}
                  title="Edit playlist details"
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold text-white/90 hover:text-white hover:bg-white/5 transition-all whitespace-nowrap cursor-pointer"
                >
                  <Pencil size={12} />
                  <span>Edit Details</span>
                </button>
              )}

              {isYours && (
                <>
                  <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />
                  <button
                    type="button"
                    onClick={handleRemoveIdenticalSongs}
                    disabled={!hasIdenticalSongs || isRemovingIdentical || hasUnsavedTrackOrder || !!hasMoreTracks || loadingTracks}
                    title={
                      hasUnsavedTrackOrder
                        ? "Save the playlist order before removing identical songs"
                        : hasMoreTracks || loadingTracks
                          ? "Wait until every track has loaded"
                          : !hasIdenticalSongs
                            ? "No songs share an exact title and artist credit"
                            : "Remove songs with the exact same title and artists, keeping the first occurrence of each"
                    }
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap ${isRemovingIdentical
                        ? "bg-[#e91429] text-white cursor-wait"
                        : hasIdenticalSongs && !hasUnsavedTrackOrder && !hasMoreTracks && !loadingTracks
                          ? "hover:bg-[#e91429]/10 text-[#e91429] hover:text-red-400 cursor-pointer font-bold"
                          : "text-[#535353] cursor-not-allowed"
                      }`}
                  >
                    <Trash2 size={12} className={isRemovingIdentical ? "animate-pulse" : ""} />
                    <span>{isRemovingIdentical ? "Removing..." : "Remove Identical"}</span>
                  </button>
                </>
              )}

              {selected.size > 0 && (
                <>
                  {(isYours || isEditable) && <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />}

                  <span className="text-xs text-[#B3B3B3] font-bold px-3 select-none">
                    {selected.size} selected
                  </span>

                  {isYours && (
                    <>
                      <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />
                      <button
                        onClick={handleDelete}
                        title="Remove selected tracks from playlist"
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full hover:bg-[#e91429]/10 text-[#e91429] hover:text-red-400 text-xs font-semibold transition-all cursor-pointer whitespace-nowrap"
                      >
                        <Trash2 size={12} />
                        <span>Remove</span>
                      </button>
                    </>
                  )}

                  {/* {isYours && (
                    <>
                      <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />
                      <button
                        type="button"
                        onClick={handleRemoveDuplicates}
                        disabled={!hasDuplicates || isRemovingDuplicates || hasUnsavedTrackOrder}
                        title={
                          hasUnsavedTrackOrder
                            ? "Please save your custom track order before removing duplicates"
                            : !hasDuplicates
                              ? "No duplicate tracks found in this playlist"
                              : "Remove duplicate tracks, keeping the first occurrence of each"
                        }
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap ${isRemovingDuplicates
                            ? "bg-[#e91429] text-white cursor-wait"
                            : hasDuplicates && !hasUnsavedTrackOrder
                              ? "hover:bg-[#e91429]/10 text-[#e91429] hover:text-red-400 cursor-pointer font-bold"
                              : "text-[#535353] cursor-not-allowed"
                          }`}
                      >
                        <Trash2 size={12} className={isRemovingDuplicates ? "animate-pulse" : ""} />
                        <span>Remove Duplicates</span>
                      </button>
                    </>
                  )} */}

                  <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />
                  <div className="relative" data-playlist-flyout>
                    <button
                      ref={playlistFlyoutBtnRef}
                      onClick={() => {
                        if (!playlistFlyoutOpen) {
                          const rect = playlistFlyoutBtnRef.current?.getBoundingClientRect();
                          if (rect) setPlaylistFlyoutDropdownPos({ top: rect.bottom + 4, left: rect.left });
                        }
                        setPlaylistFlyoutOpen(o => !o);
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-full hover:bg-white/5 text-white text-xs font-semibold transition-all cursor-pointer whitespace-nowrap"
                    >
                      <Plus size={12} />
                      <span>Add to Playlist</span>
                      <ChevronDown size={10} className={`transition-transform duration-200 ${playlistFlyoutOpen ? "rotate-180" : ""}`} />
                    </button>
                    {playlistFlyoutOpen && playlistFlyoutDropdownPos && createPortal(
                      <div
                        data-playlist-menu
                        style={{
                          position: "fixed",
                          top: playlistFlyoutDropdownPos.top,
                          left: playlistFlyoutDropdownPos.left,
                          maxHeight: `calc(100vh - ${playlistFlyoutDropdownPos.top}px - 16px)`,
                          overflowY: "auto",
                          zIndex: 9999
                        }}
                        className="w-64 bg-[#282828] rounded-lg border border-[#383838] shadow-2xl overflow-hidden">
                        <div className="px-4 py-2.5 border-b border-[#383838]">
                          <p className="text-[11px] font-bold uppercase tracking-widest text-[#B3B3B3]">Add {selected.size} track{selected.size > 1 ? "s" : ""} to…</p>
                        </div>
                        <div className="max-h-52 overflow-y-auto py-1">
                          <button
                            type="button"
                            onClick={handleCreatePlaylist}
                            className="w-full flex items-center gap-3 px-4 py-2 hover:bg-[#383838] transition-colors text-left cursor-pointer border-b border-[#383838]"
                          >
                            <div className="w-8 h-8 rounded shrink-0 bg-[#1DB954] flex items-center justify-center text-black font-bold">
                              <Plus size={16} />
                            </div>
                            <div className="min-w-0">
                              <p className="text-white text-[13px] font-medium truncate">Create New Playlist</p>
                              <p className="text-[#B3B3B3] text-[11px]">Start a new playlist with these tracks</p>
                            </div>
                          </button>
                          {playlists.filter(pl => pl.owner === "yours").length === 0 ? (
                            <div className="px-4 py-3 text-xs text-[#888888]">No playlists owned by you.</div>
                          ) : (
                            playlists.filter(pl => pl.owner === "yours").map(pl => (
                              <button
                                key={pl.id}
                                type="button"
                                onClick={() => handleAddToPlaylist(pl.id)}
                                className="w-full flex items-center gap-3 px-4 py-2 hover:bg-[#383838] transition-colors text-left cursor-pointer"
                              >
                                <div className="w-8 h-8 rounded shrink-0 bg-[#383838] overflow-hidden">
                                  {pl.cover.startsWith("http") ? (
                                    <img src={pl.cover} className="w-full h-full object-cover" alt="" />
                                  ) : (
                                    <div className={`w-full h-full ${pl.cover}`} />
                                  )}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p className="text-white text-[13px] font-medium truncate">{pl.name}</p>
                                  <p className="text-[#B3B3B3] text-[11px]">{getPlaylistTrackCount(pl)} tracks</p>
                                </div>
                              </button>
                            ))
                          )}
                        </div>
                      </div>,
                      document.body
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowOverlap(o => !o)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap cursor-pointer border ${showOverlap
                ? "bg-[#1DB954]/15 text-[#1DB954] border-[#1DB954]/40 font-bold hover:bg-[#1DB954]/25"
                : "bg-[#282828] text-white/90 border-[#3e3e3e]/80 hover:bg-white/5 hover:text-white"
              }`}
          >
            <Copy size={12} className={showOverlap ? "text-[#1DB954]" : "text-white/70"} />
            <span>Show Song Overlap</span>
          </button>
        </div>

        {/* Right Side: Filters, Search, View, Selection Options */}
        <div className="flex flex-wrap items-center gap-2 md:gap-3 lg:justify-end flex-1 min-w-0 w-full">
          <div className="w-full md:w-auto md:flex-1 md:max-w-xs relative min-w-[140px]">
            <Search size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#B3B3B3]" />
            <input
              type="text"
              placeholder="Search tracks..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              id="workspace-search-input"
              name="workspaceSearch"
              className="w-full pl-9 pr-4 py-2 bg-[#282828] rounded-full text-[12px] md:text-[13px] text-white placeholder-[#B3B3B3] border border-[#3e3e3e]/80 focus:border-[#1DB954]/50 focus:bg-[#333333] outline-none transition-all"
            />
          </div>



          <div className="flex flex-wrap items-center bg-[#282828] border border-[#3e3e3e]/80 rounded-2xl sm:rounded-full p-0.5 shadow-md">
            <div className="relative" data-groupby-dropdown>
              <button
                ref={groupByBtnRef}
                onClick={() => {
                  if (!groupByOpen) {
                    const rect = groupByBtnRef.current?.getBoundingClientRect();
                    if (rect) setGroupByDropdownPos({ top: rect.bottom + 4, left: rect.left });
                  }
                  setGroupByOpen(o => !o);
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap cursor-pointer ${groupByOpen
                  ? "bg-[#333333] text-white"
                  : groupBy !== "none"
                    ? "text-[#1DB954] hover:bg-[#1DB954]/10 font-bold"
                    : "text-[#B3B3B3] hover:text-white hover:bg-white/5"
                  }`}
              >
                <ListMusic size={12} className={groupBy !== "none" ? "text-[#1DB954]" : ""} />
                <span>
                  Group:{" "}
                  <span className={groupBy !== "none" ? "text-[#1DB954] font-bold" : "text-white font-semibold"}>
                    {groupBy === "none" ? "None" : (GROUP_BY_LABELS[groupBy] || groupBy)}
                  </span>
                </span>
                <ChevronDown size={10} className={`transition-transform duration-200 ${groupByOpen ? "rotate-180" : ""}`} />
              </button>
              {groupByOpen && groupByDropdownPos && createPortal(
                <div
                  data-groupby-menu
                  style={{
                    position: "fixed",
                    top: groupByDropdownPos.top,
                    left: groupByDropdownPos.left,
                    maxHeight: `calc(100vh - ${groupByDropdownPos.top}px - 16px)`,
                    overflowY: "auto",
                    zIndex: 9999
                  }}
                  className="w-56 bg-[#282828] rounded-lg shadow-2xl border border-[#383838] py-1"
                >
                  <div className="px-3 py-1.5 border-b border-[#383838] mb-1">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                      Primary Group By
                    </p>
                  </div>
                  <button
                    onClick={() => {
                      setGroupBy("none");
                      setSubGroupBy("none");
                      setGroupByOpen(false);
                      setCollapsedGroups(new Set());
                    }}
                    className={`w-full text-left px-4 py-2 text-[13px] flex items-center justify-between transition-colors cursor-pointer ${groupBy === "none" ? "text-[#1DB954] bg-[#1DB954]/10" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                  >
                    <span>None (Flat List)</span>
                    {groupBy === "none" && <Check size={12} />}
                  </button>
                  {GROUPABLE_COLUMNS
                    .filter((column) => enableDeprecatedApis || column.id !== "genre")
                    .map((column) => {
                      const option = column.id as GroupBy;
                      const isActive = groupBy === option;
                      return (
                        <button
                          key={option}
                          onClick={() => {
                            setGroupBy(option);
                            if (subGroupBy === option) {
                              setSubGroupBy("none");
                            }
                            setGroupByOpen(false);
                            setCollapsedGroups(new Set());
                          }}
                          className={`w-full text-left px-4 py-2 text-[13px] flex items-center justify-between transition-colors cursor-pointer ${isActive ? "text-[#1DB954] bg-[#1DB954]/10" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                        >
                          <span>{column.label}</span>
                          {isActive && <Check size={12} className="text-[#1DB954]" />}
                        </button>
                      );
                    })}

                  {groupBy !== "none" && (
                    <>
                      <div className="border-t border-[#383838] my-1" />
                      <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                        Sort Groups By
                      </div>
                      <div className="max-h-40 overflow-y-auto">
                        {visibleGroupSortOptions.map(opt => (
                          <button
                            key={opt.id}
                            onClick={() => {
                              setGroupBySortKey(opt.id);
                            }}
                            className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${groupBySortKey === opt.id ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                          >
                            <span>{opt.label}</span>
                            {groupBySortKey === opt.id && <Check size={12} />}
                          </button>
                        ))}
                      </div>
                      <div className="border-t border-[#383838] my-1" />
                      <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                        Sort Group Direction
                      </div>
                      <button
                        onClick={() => {
                          setGroupByDir("asc");
                        }}
                        className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${groupByDir === "asc" ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                      >
                        <span>Ascending ({getGroupSortDirLabel(groupBySortKey, "asc", groupBy)})</span>
                        {groupByDir === "asc" && <Check size={12} />}
                      </button>
                      <button
                        onClick={() => {
                          setGroupByDir("desc");
                        }}
                        className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${groupByDir === "desc" ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                      >
                        <span>Descending ({getGroupSortDirLabel(groupBySortKey, "desc", groupBy)})</span>
                        {groupByDir === "desc" && <Check size={12} />}
                      </button>
                    </>
                  )}
                </div>,
                document.body
              )}
            </div>

            {groupBy !== "none" && (
              <>
                <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />
                <div className="relative" data-subgroupby-dropdown>
                  <button
                    ref={subGroupByBtnRef}
                    onClick={() => {
                      if (!subGroupByOpen) {
                        const rect = subGroupByBtnRef.current?.getBoundingClientRect();
                        if (rect) setSubGroupByDropdownPos({ top: rect.bottom + 4, left: rect.left });
                      }
                      setSubGroupByOpen(o => !o);
                    }}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap cursor-pointer ${subGroupByOpen
                      ? "bg-[#333333] text-white"
                      : subGroupBy !== "none"
                        ? "text-[#1DB954] hover:bg-[#1DB954]/10 font-bold"
                        : "text-[#B3B3B3] hover:text-white hover:bg-white/5"
                      }`}
                  >
                    <ListMusic size={12} className={subGroupBy !== "none" ? "text-[#1DB954]" : ""} />
                    <span>
                      Sub-group:{" "}
                      <span className={subGroupBy !== "none" ? "text-[#1DB954] font-bold" : "text-white font-semibold"}>
                        {subGroupBy === "none" ? "None" : (GROUP_BY_LABELS[subGroupBy] || subGroupBy)}
                      </span>
                    </span>
                    <ChevronDown size={10} className={`transition-transform duration-200 ${subGroupByOpen ? "rotate-180" : ""}`} />
                  </button>
                  {subGroupByOpen && subGroupByDropdownPos && createPortal(
                    <div
                      data-subgroupby-menu
                      style={{
                        position: "fixed",
                        top: subGroupByDropdownPos.top,
                        left: subGroupByDropdownPos.left,
                        maxHeight: `calc(100vh - ${subGroupByDropdownPos.top}px - 16px)`,
                        overflowY: "auto",
                        zIndex: 9999
                      }}
                      className="w-56 bg-[#282828] rounded-lg shadow-2xl border border-[#383838] z-50 py-1"
                    >
                      <div className="px-3 py-1.5 border-b border-[#383838] mb-1">
                        <p className="text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                          Secondary Sub-group By
                        </p>
                      </div>
                      <button
                        onClick={() => {
                          setSubGroupBy("none");
                          setSubGroupByOpen(false);
                          setCollapsedGroups(new Set());
                        }}
                        className={`w-full text-left px-4 py-2 text-[13px] flex items-center justify-between transition-colors cursor-pointer ${subGroupBy === "none" ? "text-[#1DB954] bg-[#1DB954]/10" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                      >
                        <span>None (No Sub-group)</span>
                        {subGroupBy === "none" && <Check size={12} />}
                      </button>
                      {GROUPABLE_COLUMNS
                        .filter((column) => (enableDeprecatedApis || column.id !== "genre") && column.id !== groupBy)
                        .map((column) => {
                          const option = column.id as GroupBy;
                          const isActive = subGroupBy === option;
                          return (
                            <button
                              key={option}
                              onClick={() => {
                                setSubGroupBy(option);
                                setSubGroupByOpen(false);
                                setCollapsedGroups(new Set());
                              }}
                              className={`w-full text-left px-4 py-2 text-[13px] flex items-center justify-between transition-colors cursor-pointer ${isActive ? "text-[#1DB954] bg-[#1DB954]/10" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                            >
                              <span>{column.label}</span>
                              {isActive && <Check size={12} className="text-[#1DB954]" />}
                            </button>
                          );
                        })}

                      {subGroupBy !== "none" && (
                        <>
                          <div className="border-t border-[#383838] my-1" />
                          <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                            Sort Sub-groups By
                          </div>
                          <div className="max-h-40 overflow-y-auto">
                            {visibleSubGroupSortOptions.map(opt => (
                              <button
                                key={opt.id}
                                onClick={() => {
                                  setSubGroupBySortKey(opt.id);
                                }}
                                className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${subGroupBySortKey === opt.id ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                              >
                                <span>{opt.label}</span>
                                {subGroupBySortKey === opt.id && <Check size={12} />}
                              </button>
                            ))}
                          </div>
                          <div className="border-t border-[#383838] my-1" />
                          <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-[#888888]">
                            Sort Sub-group Direction
                          </div>
                          <button
                            onClick={() => {
                              setSubGroupByDir("asc");
                            }}
                            className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${subGroupByDir === "asc" ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                          >
                            <span>Ascending ({getGroupSortDirLabel(subGroupBySortKey, "asc", subGroupBy)})</span>
                            {subGroupByDir === "asc" && <Check size={12} />}
                          </button>
                          <button
                            onClick={() => {
                              setSubGroupByDir("desc");
                            }}
                            className={`w-full text-left px-4 py-1.5 text-[12px] flex items-center justify-between transition-colors cursor-pointer ${subGroupByDir === "desc" ? "text-[#1DB954] bg-[#1DB954]/10 font-bold" : "text-[#B3B3B3] hover:text-white hover:bg-[#383838]"}`}
                          >
                            <span>Descending ({getGroupSortDirLabel(subGroupBySortKey, "desc", subGroupBy)})</span>
                            {subGroupByDir === "desc" && <Check size={12} />}
                          </button>
                        </>
                      )}
                    </div>,
                    document.body
                  )}
                </div>
              </>
            )}

            <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block" />

            <div className="relative" data-cols-dropdown>
              <button
                ref={columnsBtnRef}
                onClick={() => {
                  if (!columnsOpen) {
                    const rect = columnsBtnRef.current?.getBoundingClientRect();
                    if (rect) setColumnsDropdownPos({ top: rect.bottom + 4, left: rect.right - 192 });
                  }
                  setColumnsOpen(o => !o);
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all whitespace-nowrap cursor-pointer ${columnsOpen
                  ? "bg-white text-black"
                  : "text-[#B3B3B3] hover:text-white hover:bg-white/5"
                  }`}
              >
                <Columns3 size={12} />
                <span>Columns</span>
                <ChevronDown size={10} className={`transition-transform duration-200 ${columnsOpen ? "rotate-180" : ""}`} />
              </button>
              {columnsOpen && columnsDropdownPos && createPortal(
                <div
                  data-cols-menu
                  style={{
                    position: "fixed",
                    top: columnsDropdownPos.top,
                    left: columnsDropdownPos.left,
                    maxHeight: `calc(100vh - ${columnsDropdownPos.top}px - 16px)`,
                    overflowY: "auto",
                    zIndex: 9999
                  }}
                  className="w-48 bg-[#282828] rounded-lg border border-[#383838] shadow-2xl py-1 overflow-hidden flex flex-col">
                  <div className="px-4 py-2 border-b border-[#383838] shrink-0">
                    <p className="text-[11px] font-bold uppercase tracking-widest text-[#B3B3B3]">Toggle Columns</p>
                  </div>
                  <div className="max-h-60 overflow-y-auto py-1">
                    {ALL_COLUMNS.filter(col => enableDeprecatedApis || !DEPRECATED_COLUMNS.has(col.id as ColId)).map(col => (
                      <button key={col.id} onClick={() => toggleColVisibility(col.id as ColId)}
                        disabled={(groupBy !== "none" && groupBy === col.id) || (subGroupBy !== "none" && subGroupBy === col.id)}
                        className={`w-full flex items-center justify-between px-4 py-2 text-[13px] transition-colors text-left ${((groupBy !== "none" && groupBy === col.id) || (subGroupBy !== "none" && subGroupBy === col.id)) ? "cursor-not-allowed bg-[#1DB954]/10" : "hover:bg-[#383838] cursor-pointer"}`}>
                        <span className={visibleCols.has(col.id as ColId) ? "text-white" : "text-[#535353]"}>{col.label}</span>
                        {visibleCols.has(col.id as ColId) && <Check size={12} className="text-[#1DB954]" />}
                      </button>
                    ))}
                  </div>
                </div>,
                document.body
              )}
            </div>

            {groupBy !== "none" && (
              <>
                {(() => {
                  const totalGroupKeys: string[] = [];
                  groupedData.forEach(g => {
                    totalGroupKeys.push(g.key);
                    g.subGroups.forEach(sg => {
                      if (sg.label) totalGroupKeys.push(sg.key);
                    });
                  });
                  const allCollapsed = collapsedGroups.size >= totalGroupKeys.length && totalGroupKeys.length > 0;
                  return (
                    <>
                      <div className="w-px h-3.5 bg-[#3e3e3e]/80 mx-1 hidden sm:block animate-in fade-in duration-200" />
                      <button
                        onClick={() => {
                          if (allCollapsed) {
                            setCollapsedGroups(new Set());
                          } else {
                            setCollapsedGroups(new Set(totalGroupKeys));
                          }
                        }}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all text-[#B3B3B3] hover:text-white hover:bg-white/5 whitespace-nowrap cursor-pointer animate-in fade-in duration-200"
                        title={allCollapsed ? "Expand all sections" : "Collapse all sections"}
                      >
                        {allCollapsed ? (
                          <>
                            <ChevronsUpDown size={12} />
                            <span>Expand All</span>
                          </>
                        ) : (
                          <>
                            <ChevronsDownUp size={12} />
                            <span>Collapse All</span>
                          </>
                        )}
                      </button>
                    </>
                  );
                })()}
              </>
            )}
          </div>

        </div>
      </div>

      {/* Table */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {loadingTracks && playlistTracks.length === 0 ? (
          <div className="absolute inset-0 z-20 flex items-center justify-center px-6 bg-[#121212]/80 backdrop-blur-sm">
            <div className="flex flex-col items-center text-center w-full max-w-sm">
              <p className="text-[#B3B3B3] text-sm font-semibold">Fetching tracks & metadata from Spotify...</p>
              <p className="text-[#535353] text-xs mt-1">Loading your playlist's metadata and tracks...</p>
              <div className="mt-4 w-full rounded-full bg-[#1a1a1a] border border-[#282828] p-1">
                <div className="h-2 rounded-full bg-gradient-to-r from-[#1DB954] via-[#29d97f] to-[#7CFFB2] transition-all duration-300 ease-out" style={{ width: `${Math.max(4, loadingTracksProgress)}%` }} />
              </div>
              <p className="mt-2 text-[11px] font-mono text-[#B3B3B3]">{Math.round(loadingTracksProgress)}%</p>
            </div>
          </div>
        ) : null}

        {/* Sleek top loading progress bar when we already have tracks to display */}
        {loadingTracks && playlistTracks.length > 0 && (
          <div className="absolute top-0 left-0 right-0 z-20 h-[2px] bg-transparent">
            <div className="h-full bg-gradient-to-r from-[#1DB954] via-[#29d97f] to-[#7CFFB2] transition-all duration-300 ease-out" style={{ width: `${loadingTracksProgress}%` }} />
          </div>
        )}

        {/* Sleek top loading progress bar when sorting tracks */}
        {!loadingTracks && sortingProgress !== null && (
          <div className="absolute top-0 left-0 right-0 z-20 h-[2px] bg-transparent">
            <div className="h-full bg-gradient-to-r from-[#1DB954] via-[#29d97f] to-[#7CFFB2] transition-all duration-200 ease-out" style={{ width: `${sortingProgress}%` }} />
          </div>
        )}

        <div ref={tableScrollRef} className={`h-full overflow-auto ${(loadingTracks && playlistTracks.length === 0) ? "opacity-0 pointer-events-none" : ""}`}>

          <table className="w-full min-w-[1200px] border-collapse">
            <thead className="sticky top-0 z-10 bg-[#121212]">
              <tr className="border-b border-[#282828]">
                <th className="w-10 px-4 py-3 text-left">
                  <button onClick={toggleAll}
                    className={`w-4 h-4 rounded border flex items-center justify-center transition-colors cursor-pointer ${selected.size === sorted.length && sorted.length > 0 ? "bg-[#1DB954] border-[#1DB954]" : "border-[#535353] hover:border-white"}`}>
                    {selected.size === sorted.length && sorted.length > 0 && <Check size={10} className="text-black" />}
                  </button>
                </th>
                <th className="w-8 px-2 py-3 text-center text-[10px] uppercase tracking-widest text-[#B3B3B3] font-semibold">#</th>
                {columnOrder
                  .filter(id => visibleCols.has(id))
                  .filter(id => enableDeprecatedApis || !DEPRECATED_COLUMNS.has(id))
                  .map(id => {
                    const col = ALL_COLUMNS.find(c => c.id === id)!;
                    return <ColHeader key={id} col={id} label={col.label} />;
                  })}
              </tr>
            </thead>
            <tbody>
              {sorted.length === 0 ? (
                <tr>
                  <td colSpan={totalColSpan} className="text-center py-20 text-[#535353] text-sm">
                    No tracks found in this playlist.
                  </td>
                </tr>
              ) : (() => {
                const renderTrackRow = (track: Track, globalIdx: number, isNested?: boolean) => {
                  const trackKey = getTrackOrderKey(track);
                  const isSelected = selected.has(trackKey);
                  const trackImage = track.cover;
                  const isPlayingTrack = currentPlaybackTrackId === String(track.id);

                  return (
                    <tr
                      key={trackKey}
                      draggable={canReorderTracks}
                      onMouseDown={(e) => {
                        if (e.shiftKey) e.preventDefault();
                      }}
                      onDragStart={() => handleTrackDragStart(trackKey)}
                      onDragEnter={() => handleTrackDragEnter(trackKey)}
                      onDragEnd={handleTrackDragEnd}
                      onDragOver={(e) => e.preventDefault()}
                      className={`group border-b border-[#282828]/40 hover:bg-[#282828]/60 transition-colors cursor-pointer select-none ${isPlayingTrack ? "bg-[#1DB954]/10 hover:bg-[#1DB954]/15" : isSelected ? "bg-[#1DB954]/10 hover:bg-[#1DB954]/15" : globalIdx % 2 === 0 ? "" : "bg-[#181818]/40"
                        }`}
                      onClick={(e) => handleRowClick(e, trackKey)}
                    >
                      <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={(e) => { e.stopPropagation(); handleRowClick(e, trackKey); }}
                          className={`w-4 h-4 rounded border flex items-center justify-center transition-colors cursor-pointer ${isSelected ? "bg-[#1DB954] border-[#1DB954]" : "border-[#535353] hover:border-white"
                            }`}
                        >
                          {isSelected && <Check size={10} className="text-black" />}
                        </button>
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        <span className={`text-[12px] font-mono group-hover:hidden ${isPlayingTrack ? "text-[#1DB954] font-semibold" : "text-[#B3B3B3]"}`}>
                          {isPlayingTrack ? (
                            <Volume2 size={12} className="text-[#1DB954] mx-auto" />
                          ) : (
                            globalIdx + 1
                          )}
                        </span>
                        <Play
                          size={12}
                          className="text-white fill-white hidden group-hover:block cursor-pointer mx-auto"
                          onClick={(e) => {
                            e.stopPropagation();
                            playTrackSequence(playSequence, playSequence.findIndex(sortedTrack => getTrackOrderKey(sortedTrack) === trackKey)).catch(() =>
                              toast.error("Could not play track. Is Spotify open on an active device?")
                            );
                          }}
                        />
                      </td>
                      {columnOrder
                        .filter((colId) => visibleCols.has(colId))
                        .filter((colId) => enableDeprecatedApis || !DEPRECATED_COLUMNS.has(colId))
                        .map((colId) => {
                          const cell = (() => {
                            if (colId === "title") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className={`flex items-center gap-3 ${isNested ? "pl-6" : ""}`}>
                                    <div
                                      onClick={(e) => { e.stopPropagation(); onNavigateToTrack(track.id); }}
                                      className="w-9 h-9 bg-[#282828] rounded shrink-0 overflow-hidden flex items-center justify-center cursor-pointer hover:opacity-85 transition-opacity"
                                    >
                                      {trackImage ? (
                                        <ImageWithFallback src={trackImage} alt="" className="w-full h-full object-cover" />
                                      ) : (
                                        <Music2 size={14} className="text-[#B3B3B3]" />
                                      )}
                                    </div>
                                    <div className="min-w-0 flex flex-col">
                                      <div
                                        onClick={(e) => { e.stopPropagation(); onNavigateToTrack(track.id); }}
                                        className="cursor-pointer hover:underline hover:text-[#1DB954] transition-colors flex items-center gap-1.5"
                                      >
                                        <TextCarousel text={track.title} className="text-white text-[13px] font-semibold max-w-[280px]" />
                                        {showOverlap && isTrackOverlap(track) && (
                                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#1DB954]/15 text-[#1DB954] border border-[#1DB954]/30 shrink-0 select-none">
                                            Overlap
                                          </span>
                                        )}
                                      </div>
                                      <div
                                        onClick={(e) => {
                                          if (track.artistId) {
                                            e.stopPropagation();
                                            onNavigateToArtist(track.artistId);
                                          }
                                        }}
                                        className={track.artistId ? "cursor-pointer hover:underline hover:text-white transition-colors" : ""}
                                      >
                                        <TextCarousel text={(track.artist || "").split(", ")[0]} className="text-[#B3B3B3] text-[11px] max-w-[300px]" />
                                      </div>
                                    </div>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "trackNumber") {
                              return (
                                <td key={colId} className="px-3 py-2.5 text-[#B3B3B3] text-[12px] font-mono">
                                  {track.trackNumber !== undefined ? track.trackNumber : <span className="text-[#535353]">-</span>}
                                </td>
                              );
                            }
                            if (colId === "firstArtist") {
                              const displayArtist = (track.artist || "").split(",")[0].trim();
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div
                                    onClick={(e) => {
                                      if (track.artistId) {
                                        e.stopPropagation();
                                        onNavigateToArtist(track.artistId);
                                      }
                                    }}
                                    className={track.artistId ? "cursor-pointer hover:underline hover:text-[#1DB954] transition-colors" : ""}
                                  >
                                    <TextCarousel text={displayArtist} className="text-[#B3B3B3] text-[13px] max-w-[200px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "artist") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div
                                    onClick={(e) => {
                                      if (track.artistId) {
                                        e.stopPropagation();
                                        onNavigateToArtist(track.artistId);
                                      }
                                    }}
                                    className={track.artistId ? "cursor-pointer hover:underline hover:text-[#1DB954] transition-colors" : ""}
                                  >
                                    <TextCarousel text={track.artist} className="text-[#B3B3B3] text-[13px] max-w-[200px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "album") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div
                                    onClick={(e) => {
                                      if (track.albumId) {
                                        e.stopPropagation();
                                        onNavigateToAlbum(track.albumId);
                                      }
                                    }}
                                    className={track.albumId ? "cursor-pointer hover:underline hover:text-[#1DB954] transition-colors" : ""}
                                  >
                                    <TextCarousel text={track.album} className="text-[#B3B3B3] text-[13px] max-w-[200px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "firstGenre") {
                              const displayGenre = (track.genre || "").split(",")[0].trim();
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <TextCarousel text={displayGenre} className="text-[11px] text-[#B3B3B3] bg-[#282828] px-2 py-0.5 rounded-full max-w-[140px]" />
                                </td>
                              );
                            }
                            if (colId === "genre") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <TextCarousel text={track.genre} className="text-[11px] text-[#B3B3B3] bg-[#282828] px-2 py-0.5 rounded-full max-w-[140px]" />
                                </td>
                              );
                            }
                            if (colId === "releaseYear") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex justify-center">
                                    <TextCarousel text={String(track.releaseYear)} className="text-[#B3B3B3] text-[12px] font-mono max-w-[90px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "releaseDate") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex justify-center">
                                    <TextCarousel text={formatDate(track.releaseDate || String(track.releaseYear))} className="text-[#B3B3B3] text-[12px] font-mono max-w-[120px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "dateAdded") {
                              return (
                                <td key={colId} className="px-3 py-2.5 min-w-[160px]">
                                  <div className="flex justify-center">
                                    <TextCarousel text={formatDate(track.dateAdded)} className="text-[#B3B3B3] text-[12px] font-mono max-w-[160px]" />
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "bpm") {
                              return (
                                <td key={colId} className="px-3 py-2.5 text-[#B3B3B3] text-[12px] font-mono">
                                  {track.bpm !== undefined ? track.bpm : <span className="text-[#535353]">-</span>}
                                </td>
                              );
                            }
                            if (colId === "popularity") {
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-[#1DB954] h-full" style={{ width: `${Math.min(100, Math.max(0, track.popularity))}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[12px] font-mono w-8 text-right shrink-0">
                                      {Math.round(track.popularity)}
                                    </span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "energy") {
                              if (track.energy === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const energyPct = Math.round(track.energy * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-[#1DB954] h-full" style={{ width: `${energyPct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{energyPct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "danceability") {
                              if (track.danceability === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.danceability * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-purple-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "valence") {
                              if (track.valence === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.valence * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-amber-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "acousticness") {
                              if (track.acousticness === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.acousticness * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-cyan-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "instrumentalness") {
                              if (track.instrumentalness === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.instrumentalness * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-pink-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "speechiness") {
                              if (track.speechiness === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.speechiness * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-indigo-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "liveness") {
                              if (track.liveness === undefined) {
                                return (
                                  <td key={colId} className="px-3 py-2.5 text-[#535353] text-[12px] font-mono">
                                    -
                                  </td>
                                );
                              }
                              const pct = Math.round(track.liveness * 100);
                              return (
                                <td key={colId} className="px-3 py-2.5">
                                  <div className="flex items-center justify-center gap-2">
                                    <div className="w-16 bg-[#282828] h-1.5 rounded-full overflow-hidden shrink-0">
                                      <div className="bg-emerald-500 h-full" style={{ width: `${pct}%` }} />
                                    </div>
                                    <span className="text-[#B3B3B3] text-[11px] font-mono shrink-0">{pct}%</span>
                                  </div>
                                </td>
                              );
                            }
                            if (colId === "loudness") {
                              return (
                                <td key={colId} className="px-3 py-2.5 text-[#B3B3B3] text-[12px] font-mono">
                                  {track.loudness !== undefined ? `${track.loudness.toFixed(1)} dB` : <span className="text-[#535353]">-</span>}
                                </td>
                              );
                            }
                            if (colId === "duration") {
                              return (
                                <td key={colId} className="px-3 py-2.5 text-[#B3B3B3] text-[12px] font-mono">
                                  {track.duration}
                                </td>
                              );
                            }
                            return null;
                          })();
                          if (cell && React.isValidElement(cell)) {
                            const centered = isColCentered(colId);
                            return React.cloneElement(cell as React.ReactElement<any>, {
                              className: `${(cell as React.ReactElement<any>).props.className || ""} ${colMinWidths[colId] || ""} ${centered ? "text-center" : ""}`
                            });
                          }
                          return cell;
                        })}
                    </tr>
                  );
                };

                let renderedCount = 0;

                if (groupBy === "none") {
                  // Render flat list with lazy loading
                  const visibleTracks = flatSortedTracks.slice(0, visibleRowCount);
                  return (
                    <>
                      {visibleTracks.map((track, idx) => {
                        return renderTrackRow(track, idx);
                      })}
                      {visibleRowCount < flatSortedTracks.length && (
                        <tr ref={lazyTriggerRef}>
                          <td colSpan={totalColSpan} className="py-4 text-center">
                            <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-t-transparent border-[#1DB954]" />
                          </td>
                        </tr>
                      )}
                    </>
                  );
                }

                // Render grouped/subgrouped list
                const rows: React.ReactNode[] = [];

                groupedData.forEach((parentGroup) => {
                  const isParentCollapsed = collapsedGroups.has(parentGroup.key);

                  // Render parent group header
                  rows.push(
                    <tr
                      key={parentGroup.key}
                      draggable={canReorderGroups}
                      onDragStart={(e) => handleGroupDragStart(e, parentGroup.key)}
                      onDragEnter={() => handleGroupDragEnter(parentGroup.key)}
                      onDragEnd={handleGroupDragEnd}
                      onDragOver={(e) => e.preventDefault()}
                      onClick={() => toggleGroup(parentGroup.key)}
                      className={`bg-[#1a1a1a] select-none transition-colors border-b border-[#282828]/30 hover:bg-[#222]/80 ${canReorderGroups ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"}`}
                    >
                      <td colSpan={totalColSpan} className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          {isParentCollapsed ? (
                            <ChevronRight size={14} className="text-[#B3B3B3]" />
                          ) : (
                            <ChevronDown size={14} className="text-[#B3B3B3]" />
                          )}
                          <span className="text-[#B3B3B3] text-[12px] font-bold uppercase tracking-wide">
                            {GROUP_BY_LABELS[groupBy]}: <span className="text-white normal-case font-semibold">{parentGroup.label}</span>
                            <span className="ml-2 text-[#636363] font-normal">({parentGroup.tracksCount} tracks)</span>
                          </span>
                        </div>
                      </td>
                    </tr>
                  );

                  if (!isParentCollapsed) {
                    parentGroup.subGroups.forEach((subGroup) => {
                      const isSubCollapsed = collapsedGroups.has(subGroup.key);
                      const hasSubGroup = subGroupBy !== "none" && subGroupBy !== groupBy;

                      if (hasSubGroup) {
                        rows.push(
                          <tr
                            key={subGroup.key}
                            draggable={canReorderGroups}
                            onDragStart={(e) => handleGroupDragStart(e, subGroup.key)}
                            onDragEnter={() => handleGroupDragEnter(subGroup.key)}
                            onDragEnd={handleGroupDragEnd}
                            onDragOver={(e) => e.preventDefault()}
                            onClick={() => toggleGroup(subGroup.key)}
                            className={`bg-[#151515] select-none transition-colors border-b border-[#282828]/20 hover:bg-[#1a1a1a]/80 ${canReorderGroups ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"}`}
                          >
                            <td colSpan={totalColSpan} className="px-10 py-2.5">
                              <div className="flex items-center gap-2">
                                {isSubCollapsed ? (
                                  <ChevronRight size={12} className="text-[#888]" />
                                ) : (
                                  <ChevronDown size={12} className="text-[#888]" />
                                )}
                                <span className="text-[#A3A3A3] text-[11px] font-bold uppercase tracking-wide">
                                  {GROUP_BY_LABELS[subGroupBy]}: <span className="text-white normal-case font-semibold">{subGroup.label || "None"}</span>
                                  <span className="ml-2 text-[#535353] font-normal">({subGroup.tracks.length} tracks)</span>
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      }

                      if (!hasSubGroup || !isSubCollapsed) {
                        // Render tracks in this sub-group (respecting lazy loading limit)
                        const limit = Math.max(0, visibleRowCount - renderedCount);
                        const visibleTracks = subGroup.tracks.slice(0, limit);
                        const groupStartIdx = renderedCount;
                        renderedCount += visibleTracks.length;

                        visibleTracks.forEach((track, tIdx) => {
                          const globalIdx = groupStartIdx + tIdx;
                          rows.push(
                            renderTrackRow(track, globalIdx, hasSubGroup)
                          );
                        });
                      }
                    });
                  }
                });

                // Count total visible tracks to decide if sentinel is needed
                let totalVisibleTracks = 0;
                groupedData.forEach((pg) => {
                  if (!collapsedGroups.has(pg.key)) {
                    pg.subGroups.forEach((sg) => {
                      const hasSub = subGroupBy !== "none" && subGroupBy !== groupBy;
                      if (!hasSub || !collapsedGroups.has(sg.key)) {
                        totalVisibleTracks += sg.tracks.length;
                      }
                    });
                  }
                });

                return (
                  <>
                    {rows}
                    {visibleRowCount < totalVisibleTracks && (
                      <tr ref={lazyTriggerRef}>
                        <td colSpan={totalColSpan} className="py-4 text-center">
                          <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-t-transparent border-[#1DB954]" />
                        </td>
                      </tr>
                    )}
                  </>
                );
              })()}
            </tbody>
          </table>
        </div>
      </div>

      {activePlaylist && (
        <EditPlaylistModal
          isOpen={isEditModalOpen}
          onClose={() => setIsEditModalOpen(false)}
          mode="edit"
          playlist={activePlaylist}
          setPlaylists={setPlaylists}
        />
      )}

      <EditPlaylistModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        mode="create"
        setPlaylists={setPlaylists}
        currentUserId={currentUserId}
        trackUrisToAdd={createModalTrackUris}
      />
    </div>
  );
}
