import { resilientFetch } from "./tools/httpClient";

const youtube = "https://www.youtube.com";
const channelIdPattern = /^UC[\w-]{22}$/;
const videoIdPattern = /^[\w-]{11}$/;
const latest = "(?:the )?(?:latest|newest|most recent) (?:video|upload)";
const search = String.raw`(?:open (?:the )?you\s*tube(?: app)? (?:and|then|and then) search (?:for )?|search (?:on )?you\s*tube (?:for )?)`;
const searchAndPlay = new RegExp(`^${search}(.+?) (?:and then|and|then) play ${latest}$`, "iu");
const playLatest = new RegExp(`^play ${latest} (?:from|by|of) (.+?) on you\\s*tube$`, "iu");
const searchOnly = new RegExp(`^${search}(.+)$`, "iu");
const searchAndFirst = new RegExp(`^${search}(.+?) (?:and then|and|then) play (?:the )?(?:first|top) (?:one|result|video)$`, "iu");
const playSearch = /^(?:find and )?play (.+?) on you\s*tube$/iu;

export type YouTubeCommand = { action: "search" | "latest" | "first" | "pick"; query: string };
type Video = { id: string; title: string; channel: string };
export type YouTubeDestination = {
  url: string;
  label: string;
  summary: string;
  lookupFailed?: boolean;
  choices?: Video[];
};

export function youtubeCommand(text: string): YouTubeCommand | undefined {
  const phrase = text.trim().replace(/\s+/g, " ").replace(/^please /i, "").replace(/[.!?]+$/, "");
  const upload = searchAndPlay.exec(phrase) ?? playLatest.exec(phrase);
  const first = searchAndFirst.exec(phrase);
  const pick = playSearch.exec(phrase);
  const matchedQuery = (upload ?? first ?? pick ?? searchOnly.exec(phrase))?.[1]?.trim() ?? "";
  const query = upload || first ? matchedQuery.replace(/[,;]$/, "").trimEnd() : matchedQuery;
  if (/^(?:please )?(?:search (?:on )?you\s*tube(?: for)?|open you\s*tube and search(?: for)?)$/iu.test(phrase))
    return { action: "search", query: "" };
  if (pick && /^(?:(?:a|the|some) )?videos?$/iu.test(query)) return { action: "pick", query: "" };
  // An unsupported follow-up must never be swallowed as part of a search.
  if (!query || query.length > 150 || /\b(?:and(?: then)?|then) (?:play|open|search|send|share|call|message|like|subscribe|delete|turn|set)\b/i.test(query)) return;
  return { action: upload ? "latest" : first ? "first" : pick ? "pick" : "search", query };
}

function searchUrl(query: string): string {
  return `${youtube}/results?search_query=${encodeURIComponent(query)}`;
}

const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function initialData(html: string): unknown {
  const raw = /\bytInitialData\s*=\s*(\{.+?\});?\s*<\/script>/s.exec(html)?.[1];
  return raw ? JSON.parse(raw) : null;
}

type YouTubeText = { simpleText?: string; runs?: { text: string }[] };
const plainText = (text?: YouTubeText) => (text?.simpleText ?? text?.runs?.map((run) => run.text).join("") ?? "").slice(0, 180);

export function searchVideos(html: string): Video[] {
  type VideoRenderer = { videoId?: string; title?: YouTubeText; ownerText?: YouTubeText; upcomingEventData?: unknown };
  type Section = { itemSectionRenderer?: { contents?: { videoRenderer?: VideoRenderer }[] } };
  const data = initialData(html) as {
    contents?: { twoColumnSearchResultsRenderer?: {
      primaryContents?: { sectionListRenderer?: { contents?: Section[] } };
    } };
  } | null;
  const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? [];
  const videos = new Map<string, Video>();
  for (const section of sections) {
    for (const item of section.itemSectionRenderer?.contents ?? []) {
      const video = item.videoRenderer;
      if (!video?.videoId || video.upcomingEventData || !videoIdPattern.test(video.videoId)) continue;
      const title = plainText(video.title);
      if (title && !videos.has(video.videoId)) {
        videos.set(video.videoId, { id: video.videoId, title, channel: plainText(video.ownerText) });
        if (videos.size === 5) return [...videos.values()];
      }
    }
  }
  return [...videos.values()];
}

export function videoDestination(video: Video): YouTubeDestination {
  return {
    url: `${youtube}/watch?v=${video.id}`,
    label: "Open selected video",
    summary: `Opened “${video.title}” in YouTube. Check that playback started.`,
  };
}

function channelFromSearch(html: string, query: string): string | undefined {
  const pending: unknown[] = [initialData(html)];
  const matches = new Set<string>();
  const expected = nameKey(query);
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if ("channelRenderer" in node) {
      const channel = node.channelRenderer as { channelId?: string; title?: YouTubeText };
      const title = plainText(channel?.title);
      if (typeof channel?.channelId === "string" && channelIdPattern.test(channel.channelId) && nameKey(title) === expected)
        matches.add(channel.channelId);
    }
    for (const value of Object.values(node)) if (value && typeof value === "object") pending.push(value);
  }
  if (matches.size === 1) return [...matches][0];
}

export function latestUpload(xml: string, channelId: string, now = Date.now()): string | undefined {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const atom = "http://www.w3.org/2005/Atom";
  const yt = "http://www.youtube.com/xml/schemas/2015";
  let newest: { id: string; published: number } | undefined;
  for (const entry of doc.getElementsByTagNameNS(atom, "entry")) {
    const owner = entry.getElementsByTagNameNS(yt, "channelId")[0]?.textContent;
    const id = entry.getElementsByTagNameNS(yt, "videoId")[0]?.textContent ?? "";
    const published = Date.parse(entry.getElementsByTagNameNS(atom, "published")[0]?.textContent ?? "");
    if (owner !== channelId || !videoIdPattern.test(id) || !Number.isFinite(published) || published > now) continue;
    if (!newest || published > newest.published) newest = { id, published };
  }
  return newest?.id;
}

export async function youtubeDestination(command: YouTubeCommand, signal?: AbortSignal): Promise<YouTubeDestination> {
  const { action, query } = command;
  const results = searchUrl(query);
  if (action === "search") return {
    url: results, label: `Search YouTube for ${query}`, summary: `Opened YouTube search for “${query}”.`,
  };

  let channelId: string | undefined;
  const read = async (url: string) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 4500);
    try {
      const response = await resilientFetch(url, { signal: controller.signal, redirect: "error" }, 4500);
      if (!response.ok) throw new Error(`YouTube returned HTTP ${response.status}`);
      return await response.text();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  };
  try {
    if (action === "first" || action === "pick") {
      const choices = searchVideos(await read(results));
      if (choices.length && (action === "first" || choices.length === 1)) return videoDestination(choices[0]);
      if (choices.length > 1) return {
        url: results, label: "Open YouTube search", summary: `Opened YouTube search for “${query}”.`, choices,
      };
    } else {
      if (["technogamerz", "technogamers", "technogamerzofficial"].includes(nameKey(query))) {
        channelId = "UCX8pnu3DYUnx8qy8V_c6oHg";
      } else if (channelIdPattern.test(query)) {
        channelId = query;
      } else if (/^@[\p{L}\p{N}_.-]{3,30}$/u.test(query)) {
        channelId = /"externalId"\s*:\s*"(UC[\w-]{22})"/.exec(await read(`${youtube}/${encodeURIComponent(query).replace("%40", "@")}`))?.[1];
      } else {
        channelId = channelFromSearch(await read(results), query);
      }
      if (channelId) {
        const id = latestUpload(await read(`${youtube}/feeds/videos.xml?channel_id=${channelId}`), channelId);
        if (id) return {
          url: `${youtube}/watch?v=${id}`,
          label: `Open the latest upload from ${query}`,
          summary: `Opened the latest upload listed by “${query}” in YouTube. Check that playback started.`,
        };
      }
    }
  } catch {
    // An unavailable feed or a changed search page must never play an unrelated result.
  }
  return {
    url: channelId ? `${youtube}/channel/${channelId}/videos` : results,
    label: channelId ? `Open uploads from ${query}` : `Search YouTube for ${query}`,
    lookupFailed: true,
    summary: channelId
      ? `Opened the channel’s Videos tab. I couldn’t confirm its latest upload.`
      : action === "latest"
        ? `Opened YouTube search for “${query}”. I couldn’t identify one matching channel. Try its @handle.`
        : `Opened YouTube search for “${query}”. I couldn’t confirm a playable result.`,
  };
}
