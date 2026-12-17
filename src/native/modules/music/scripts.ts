// JXA sources for the native backend. They are constant strings: user data only ever arrives as a JSON
// document in argv[0] (parsed with JSON.parse), never spliced into the source. Music is queried with batch
// property reads (`specifier.name()` returns one array) and `whose` filters evaluated by Music itself,
// never track by track. Items are identified by `persistentID`, never by title.

const PRELUDE = `
function fail(code, msg) { throw new Error(code + ": " + msg); }
function arg(argv) { return argv.length > 0 ? JSON.parse(argv[0]) : {}; }
function lib(M) { return M.libraryPlaylists[0]; }
function s(v) { return v === null || v === undefined ? "" : String(v); }
function n(v) { return typeof v === "number" && isFinite(v) ? v : null; }
function nowPlaying(M) {
  var out = { state: "stopped", running: true, positionSeconds: null, volume: null, shuffle: null, repeat: null, track: null };
  out.state = String(M.playerState());
  try { out.volume = n(M.soundVolume()); } catch (e) {}
  try { out.shuffle = !!M.shuffleEnabled(); } catch (e) {}
  try { out.repeat = String(M.songRepeat()); } catch (e) {}
  try { out.positionSeconds = n(M.playerPosition()); } catch (e) {}
  try {
    var t = M.currentTrack;
    out.track = { id: s(t.persistentID()), title: s(t.name()), artist: s(t.artist()), album: s(t.album()),
      genre: s(t.genre()), year: n(t.year()) || null, durationSeconds: n(t.duration()) };
  } catch (e) { out.track = null; }
  return out;
}
function readTracks(spec, limit, offset) {
  var ids = spec.persistentID();
  var total = ids.length;
  var end = Math.min(total, offset + limit);
  var names = spec.name(), artists = spec.artist(), albums = spec.album(), genres = spec.genre(),
      years = spec.year(), durs = spec.duration();
  var tracks = [];
  for (var i = offset; i < end; i++) {
    tracks.push({ id: s(ids[i]), title: s(names[i]), artist: s(artists[i]), album: s(albums[i]), genre: s(genres[i]),
      year: n(years[i]) || null, durationSeconds: n(durs[i]) });
  }
  return { total: total, truncated: end < total, tracks: tracks };
}
function playlistById(M, id) {
  var spec = M.playlists.whose({ persistentID: id });
  if (spec.persistentID().length === 0) fail("NOT_FOUND", "playlist " + id);
  return spec[0];
}
function parentIdOf(p) {
  try { return s(p.parent().persistentID()) || null; } catch (e) { return null; }
}
function folderPath(M, p) {
  var parts = [];
  var cur = p;
  for (var depth = 0; depth < 16; depth++) {
    var par = null;
    try { par = cur.parent(); par.persistentID(); } catch (e) { par = null; }
    if (!par) break;
    parts.unshift(s(par.name()));
    cur = par;
  }
  return parts.length ? parts.join("/") : null;
}
function resolveFolder(M, path) {
  var parts = path.split("/").map(function (x) { return x.trim(); }).filter(function (x) { return x.length > 0; });
  var parentId = null, cur = null;
  for (var i = 0; i < parts.length; i++) {
    var cands = M.folderPlaylists.whose({ name: parts[i] });
    var count = cands.persistentID().length, found = null;
    for (var j = 0; j < count; j++) {
      if (parentIdOf(cands[j]) === parentId) { found = cands[j]; break; }
    }
    if (!found) fail("NOT_FOUND", "folder level " + (i + 1) + " of " + parts.length);
    cur = found; parentId = s(found.persistentID());
  }
  return cur;
}
`;

function script(body: string): string {
  return `${PRELUDE}\nfunction run(argv) {\n  var a = arg(argv);\n  var M = Application("Music");\n${body}\n}\n`;
}

export const NOW_PLAYING = `${PRELUDE}
function run(argv) {
  var M = Application("Music");
  if (!M.running()) return JSON.stringify({ state: "not_running", running: false, positionSeconds: null, volume: null, shuffle: null, repeat: null, track: null });
  return JSON.stringify(nowPlaying(M));
}
`;

export const PLAYBACK = script(`
  if (a.action === "play") M.play();
  else if (a.action === "pause") M.pause();
  else if (a.action === "next") M.nextTrack();
  else if (a.action === "previous") M.previousTrack();
  else if (a.action === "set_volume") M.soundVolume = a.volume;
  else if (a.action === "shuffle") M.shuffleEnabled = a.enabled;
  else if (a.action === "repeat") M.songRepeat = a.mode;
  else fail("INVALID", "unknown action");
  return JSON.stringify(nowPlaying(M));
`);

export const SEARCH_LIBRARY = script(`
  var q = a.query;
  var crit = a.field === "title" ? { name: { _contains: q } }
    : a.field === "artist" ? { artist: { _contains: q } }
    : a.field === "album" ? { album: { _contains: q } }
    : { _or: [{ name: { _contains: q } }, { artist: { _contains: q } }, { album: { _contains: q } }] };
  var spec = lib(M).tracks.whose(crit);
  return JSON.stringify(readTracks(spec, a.limit, a.offset));
`);

export const LIST_PLAYLISTS = script(`
  var P = M.playlists;
  var ids = P.persistentID(), names = P.name(), classes = P.class(), kinds = P.specialKind();
  var rows = [];
  for (var i = 0; i < ids.length; i++) {
    var cls = String(classes[i]), sk = String(kinds[i]);
    var kind = cls === "folderPlaylist" ? "folder" : cls === "libraryPlaylist" ? "system"
      : (sk !== "none" && sk !== "folder") ? "system" : "user";
    if (kind === "system" && !a.includeSystem) continue;
    rows.push({ i: i, id: s(ids[i]), name: s(names[i]), kind: kind });
  }
  var total = rows.length;
  var end = Math.min(total, a.offset + a.limit);
  var out = [];
  for (var k = a.offset; k < end; k++) {
    var r = rows[k], p = P[r.i], count = null, kind2 = r.kind;
    if (kind2 === "user") { try { if (p.smart()) kind2 = "smart"; } catch (e) {} }
    if (a.includeTrackCounts && r.kind !== "folder") { try { count = p.tracks().length; } catch (e) { count = null; } }
    out.push({ id: r.id, name: r.name, folder: folderPath(M, p), kind: kind2, trackCount: count });
  }
  return JSON.stringify({ total: total, truncated: end < total, playlists: out });
`);

export const PLAYLIST_TRACKS = script(`
  var p = playlistById(M, a.playlistId);
  var page = readTracks(p.tracks, a.limit, a.offset);
  page.playlist = { id: a.playlistId, name: s(p.name()) };
  return JSON.stringify(page);
`);

export const PLAY = script(`
  if (a.kind === "track") {
    var spec = lib(M).tracks.whose({ persistentID: a.id });
    if (spec.persistentID().length === 0) fail("NOT_FOUND", "track " + a.id);
    M.play(spec[0]);
  } else if (a.kind === "playlist") {
    M.play(playlistById(M, a.id));
  } else fail("INVALID", "unknown kind");
  return JSON.stringify(nowPlaying(M));
`);

export const CREATE_PLAYLIST = script(`
  var folder = a.folder ? resolveFolder(M, a.folder) : null;
  var props = { name: a.name };
  if (a.description) props.description = a.description;
  var p = M.UserPlaylist(props);
  M.userPlaylists.push(p);
  var id = s(p.persistentID());
  if (folder) M.move(p, { to: folder });
  return JSON.stringify({ id: id, name: a.name, folder: a.folder ? folderPath(M, p) : null, kind: "user", trackCount: 0 });
`);

export const ADD_TO_PLAYLIST = script(`
  var p = playlistById(M, a.playlistId);
  var cls = String(p.class());
  if (cls !== "userPlaylist") fail("INVALID", "playlist is not a regular user playlist");
  try { if (p.smart()) fail("INVALID", "smart playlists cannot be edited"); } catch (e) { if (String(e.message).indexOf("INVALID") >= 0) throw e; }
  var have = {};
  p.tracks.persistentID().forEach(function (x) { have[s(x)] = true; });
  var added = [], present = [], missing = [];
  a.trackIds.forEach(function (id) {
    if (have[id]) { present.push(id); return; }
    var spec = lib(M).tracks.whose({ persistentID: id });
    if (spec.persistentID().length === 0) { missing.push(id); return; }
    M.duplicate(spec[0], { to: p });
    have[id] = true;
    added.push(id);
  });
  return JSON.stringify({ playlistId: a.playlistId, added: added, alreadyPresent: present, notFound: missing });
`);
