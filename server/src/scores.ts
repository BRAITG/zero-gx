import { MAX_BYTES, decodeDemo } from "./core/demo";
import { checkDemo, scoreDemo } from "./core/check";
import { sha256Hex } from "./core/level";
import type { Env } from "./env";
import { HttpError, readBytes, readJson } from "./http";
import { PLAYER_ROW, type Player, playerFromRow, requireIntegrity, requirePlayer, sessionPlayerId } from "./session";
import { base64url, randomId } from "./util";

const SCORES_PER_MINUTE = 30;
const BOARD_MAX = 100;
const BOARD_DEFAULT = 20;
const SHA256 = /^[0-9a-f]{64}$/;
const DEMO_KEY = /^demos\/[0-9a-f]{64}\/p_[a-z0-9]{16}\/[A-Za-z0-9_-]{8,64}\.demo\.gz$/;

const notFound = () => new HttpError(404, "Not found.");

interface LevelRef {
  kind: "official" | "community";
  name: string;
  /** Where the level file lives; its sha256 is checked after the fetch. */
  url: string;
}

const OFFICIAL = "SELECT name, release FROM official_levels WHERE sha256 = ?";
const COMMUNITY = `SELECT v.level, v.version FROM versions v JOIN levels l ON l.id = v.level
  WHERE v.sha256 = ? AND l.hidden = 0 AND v.level NOT IN (SELECT level FROM hidden_levels)`;

interface OfficialRow {
  name: string;
  release: string;
}

interface CommunityRow {
  level: string;
  version: number;
}

/** The level of the `OFFICIAL` and `COMMUNITY` rows; official wins. */
function levelRef(env: Env, official?: OfficialRow | null, community?: CommunityRow | null): LevelRef | null {
  if (official) {
    return { kind: "official", name: official.name, url: `https://raw.githubusercontent.com/BRAITG/zero-gx/${official.release}/levels/${official.name}.json` };
  }
  if (!community) return null;
  const name = `${community.level}/v${community.version}`;
  return { kind: "community", name, url: `https://raw.githubusercontent.com/${env.LEVELS_REPO}/main/levels/${community.level}/v${community.version}.json` };
}

/** The official or visible community level with this hash, or null. */
async function findLevel(env: Env, sha256: string): Promise<LevelRef | null> {
  const official = await env.DB.prepare(OFFICIAL).bind(sha256).first<OfficialRow>();
  return levelRef(env, official, official ? null : await env.DB.prepare(COMMUNITY).bind(sha256).first<CommunityRow>());
}

/** The level file's bytes: from the R2 cache, else fetched, hash-checked and cached. */
async function levelBytes(env: Env, sha256: string, url: string, fetchFn: typeof fetch): Promise<Uint8Array> {
  const key = `levels/${sha256}.json`;
  const cached = await env.DEMOS.get(key);
  if (cached) return new Uint8Array(await cached.arrayBuffer());
  const response = await fetchFn(url).catch(() => null);
  if (!response?.ok) {
    console.error({ event: "score_level_failed", reason: "fetch_failed", upstream_status: response?.status });
    throw new HttpError(502, "The level file could not be fetched.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await sha256Hex(bytes)) !== sha256) {
    console.error({ event: "score_level_failed", reason: "hash_mismatch", upstream_status: response.status });
    throw new HttpError(502, "The level file did not match its hash.");
  }
  await env.DEMOS.put(key, bytes);
  return bytes;
}

/** Counts this post against the player's minute; 429 beyond SCORES_PER_MINUTE. */
async function limitRate(env: Env, player: string): Promise<void> {
  const window = Math.floor(Date.now() / 1000 / 60);
  const row = await env.DB.prepare(
    `INSERT INTO rate (player, action, "window", count) VALUES (?, 'score', ?, 1)
     ON CONFLICT (player, action, "window") DO UPDATE SET count = count + 1 RETURNING count`,
  )
    .bind(player, window)
    .first<{ count: number }>();
  if (row!.count > SCORES_PER_MINUTE) throw new HttpError(429, "Too many scores; try again in a minute.");
}

/** `fetchFn` is the injection point for tests. */
export async function postScore(request: Request, env: Env, _params: Record<string, string>, fetchFn: typeof fetch = fetch): Promise<Response> {
  const player = await requirePlayer(request, env);
  await limitRate(env, player.id);
  const body = await readBytes(request, MAX_BYTES);
  // Only a demo signed by a genuine app on a hardware-attested device can rank.
  await requireIntegrity(request, env, [body], "strong");
  const demo = await decodeDemo(body);
  if (!demo) throw new HttpError(400, "The demo could not be read.");
  const level = await findLevel(env, demo.levelSha256);
  if (!level) throw notFound();
  const levelJson = JSON.parse(new TextDecoder().decode(await levelBytes(env, demo.levelSha256, level.url, fetchFn)));
  const errors = checkDemo(levelJson, demo.levelSha256, demo);
  if (errors.length > 0) throw new HttpError(400, errors[0]!);
  const score = scoreDemo(levelJson, demo);

  // Upload first so a stored row never points at a missing demo.
  const key = `demos/${demo.levelSha256}/${player.id}/${randomId("", 24)}.demo.gz`;
  await env.DEMOS.put(key, body);
  const before = await env.DB.prepare("SELECT demo FROM scores WHERE sha256 = ? AND player = ?").bind(demo.levelSha256, player.id).first<{ demo: string }>();
  const written = await env.DB.prepare(
    `INSERT INTO scores (sha256, player, points, fuel, hull, seconds, demo, posted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (sha256, player) DO UPDATE SET points = excluded.points, fuel = excluded.fuel, hull = excluded.hull,
       seconds = excluded.seconds, demo = excluded.demo, posted = excluded.posted
     WHERE excluded.points > scores.points RETURNING demo`,
  )
    .bind(demo.levelSha256, player.id, score.points, score.fuel, score.hull, score.seconds, key, Math.floor(Date.now() / 1000))
    .first<{ demo: string }>();
  // Delete by value: a row never returns to an old key, so it cannot point at a deleted demo.
  // Orphans from racing or failed posts are possible and left to a sweep.
  const beaten = written ? before?.demo : key;
  if (beaten) await env.DEMOS.delete(beaten);

  // Rank of the stored score, whether or not this post beat it.
  const rank = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM scores WHERE sha256 = ?1 AND player NOT IN (SELECT id FROM players WHERE banned = 1)
     AND points > (SELECT points FROM scores WHERE sha256 = ?1 AND player = ?2)`,
  )
    .bind(demo.levelSha256, player.id)
    .first<{ n: number }>();
  return Response.json({ points: score.points, rank: 1 + rank!.n, best: written !== null });
}

// Banned players are neither listed nor counted in a rank.
const BOARD_ROW = `SELECT (SELECT COUNT(*) FROM scores o
    WHERE o.sha256 = s.sha256 AND o.player NOT IN (SELECT id FROM players WHERE banned = 1) AND o.points > s.points) + 1 AS rank,
  s.player AS id, p.name, s.points, s.fuel, s.hull, s.seconds, s.demo
  FROM scores s JOIN players p ON p.id = s.player WHERE s.sha256 = ? AND p.banned = 0`;
// Population of the board: every unbanned score, not only the listed rows.
const BOARD_COUNT = "SELECT COUNT(*) AS count FROM scores s JOIN players p ON p.id = s.player WHERE s.sha256 = ? AND p.banned = 0";
// Nearest-rank quantiles at 0, 5, ..., 100%: the score at rank max(1, ceil(k*n/20)) of the ascending scores.
const BOARD_QUANTILES = `WITH RECURSIVE steps(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM steps WHERE k < 20),
  ranked AS (SELECT s.points, ROW_NUMBER() OVER (ORDER BY s.points) AS rn, COUNT(*) OVER () AS n
    FROM scores s JOIN players p ON p.id = s.player WHERE s.sha256 = ? AND p.banned = 0)
  SELECT steps.k, ranked.points FROM steps JOIN ranked ON ranked.rn = MAX(1, (steps.k * ranked.n + 19) / 20) ORDER BY steps.k`;

interface BoardRow {
  rank: number;
  id: string;
  name: string;
  points: number;
  fuel: number;
  hull: number;
  seconds: number;
  demo: string; // '' once expired (see expireDemos)
}

const boardEntry = ({ id, name, ...rest }: BoardRow) => ({ rank: rest.rank, player: { id, name }, points: rest.points, fuel: rest.fuel, hull: rest.hull, seconds: rest.seconds, demo: rest.demo || null });

/** The `limit` query parameter: BOARD_DEFAULT when absent, else its value; null unless a whole number from 1 to BOARD_MAX. */
function boardLimit(request: Request): number | null {
  const raw = new URL(request.url).searchParams.get("limit");
  if (raw === null) return BOARD_DEFAULT;
  const limit = Number(raw);
  return /^\d+$/.test(raw) && limit >= 1 && limit <= BOARD_MAX ? limit : null;
}

export async function getBoard(request: Request, env: Env, params: Record<string, string>): Promise<Response> {
  const playerId = await sessionPlayerId(request, env);
  const limit = boardLimit(request);
  // A malformed limit is refused after the auth and level checks, so it never masks a 401, 403 or 404.
  const sha256 = params.sha256!;
  const [players, official, community, top, mine, counted, quantiles] = (
    await env.DB.batch([
      env.DB.prepare(PLAYER_ROW).bind(playerId),
      env.DB.prepare(OFFICIAL).bind(sha256),
      env.DB.prepare(COMMUNITY).bind(sha256),
      env.DB.prepare(`${BOARD_ROW} ORDER BY s.points DESC, s.posted ASC, s.player ASC LIMIT ?`).bind(sha256, limit ?? BOARD_DEFAULT),
      env.DB.prepare(`${BOARD_ROW} AND s.player = ?`).bind(sha256, playerId),
      env.DB.prepare(BOARD_COUNT).bind(sha256),
      env.DB.prepare(BOARD_QUANTILES).bind(sha256),
    ])
  ).map((result) => result.results) as [Player[], OfficialRow[], CommunityRow[], BoardRow[], BoardRow[], { count: number }[], { k: number; points: number }[]];
  playerFromRow(players[0]);
  const level = SHA256.test(sha256) ? levelRef(env, official[0], community[0]) : null;
  if (!level) throw notFound();
  if (limit === null) throw new HttpError(400, `limit must be 1 to ${BOARD_MAX}.`);
  return Response.json({ level: { kind: level.kind, name: level.name }, rows: top.map(boardEntry), you: mine[0] ? boardEntry(mine[0]) : null, count: counted[0]!.count, quantiles: quantiles.map((q) => q.points) });
}

export async function getDemo(request: Request, env: Env, params: Record<string, string>): Promise<Response> {
  await requirePlayer(request, env);
  const key = `demos/${params.sha256}/${params.player}/${params.file}`;
  const object = DEMO_KEY.test(key) ? await env.DEMOS.get(key) : null;
  if (!object) throw notFound();
  return new Response(object.body, { headers: { "Content-Type": "application/octet-stream" } });
}

/** HMACs both sides under a throwaway key: the comparison then runs on digests the caller cannot predict, so its timing reveals nothing. */
async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = (text: string) => crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return base64url(new Uint8Array(await mac(given))) === base64url(new Uint8Array(await mac(expected)));
}

export async function postOfficial(request: Request, env: Env): Promise<Response> {
  const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!env.ADMIN_TOKEN || !token || !(await tokenMatches(token, env.ADMIN_TOKEN))) throw new HttpError(401, "The admin token was not accepted.");
  const { release, levels } = await readJson(request, 65536);
  if (typeof release !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(release)) throw new HttpError(400, "release must be 1 to 64 characters of letters, digits, dot, dash and underscore.");
  if (!Array.isArray(levels) || levels.length < 1 || levels.length > 200) throw new HttpError(400, "levels must hold 1 to 200 entries.");
  const upsert = env.DB.prepare(
    "INSERT INTO official_levels (sha256, name, release) VALUES (?, ?, ?) ON CONFLICT (sha256) DO UPDATE SET name = excluded.name, release = excluded.release",
  );
  const statements = levels.map((entry) => {
    const { name, sha256 } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || name.length > 64 || !/^level_[0-9]{2}(_[a-z0-9]+)*$/.test(name) || typeof sha256 !== "string" || !SHA256.test(sha256)) {
      throw new HttpError(400, "Each level needs a name like level_01 or level_01_launch and a lowercase 64-digit hex sha256.");
    }
    return upsert.bind(sha256, name, release);
  });
  await env.DB.batch(statements);
  return Response.json({ registered: statements.length });
}
