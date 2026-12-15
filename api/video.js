// Vercel Serverless Function: /api/video.js (Sessionless High-Precision Engine)
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const postUrl = req.query?.postUrl || req.query?.url || req.body?.postUrl || req.body?.url;
  if (!postUrl) {
    return res.status(400).json({ status: "error", message: "Missing postUrl parameter" });
  }

  const codeMatch = String(postUrl).match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (!codeMatch) {
    return res.status(400).json({ status: "error", message: "Invalid Instagram URL" });
  }

  const mediaTypeHint = codeMatch[1].toLowerCase();
  const shortcode = codeMatch[2];
  const isDefinitelyVideo = ["reel", "reels", "tv"].includes(mediaTypeHint);
  const cleanUrl = isDefinitelyVideo
    ? `https://www.instagram.com/reel/${shortcode}/`
    : `https://www.instagram.com/p/${shortcode}/`;

  try {
    const items = await extractMediaSessionless(shortcode, cleanUrl, isDefinitelyVideo);

    if (!items || items.length === 0) {
      return res.status(404).json({ status: "error", shortcode, message: "No downloadable media found" });
    }

    const firstVideo = items.find((i) => i.type === "video");
    const primary = firstVideo || items[0];

    return res.status(200).json({
      status: "success",
      shortcode,
      isVideo: Boolean(firstVideo),
      count: items.length,
      items,
      data: {
        videoUrl: primary.url,
        type: primary.type
      }
    });
  } catch (err) {
    return res.status(500).json({ status: "error", shortcode, message: err?.message || "Extraction failed" });
  }
}

function unescapeUrl(raw) {
  if (!raw) return "";
  return raw.replace(/\\u0026/g, "&").replace(/\\\//g, "/").replace(/&amp;/g, "&").trim();
}

async function fetchTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

function extractBestVideoFromVersionsBlock(block) {
  const urls = [];
  const regex = /"url"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = regex.exec(block)) !== null) {
    const clean = unescapeUrl(m[1]);
    if (clean.startsWith("http")) urls.push(clean);
  }
  return urls[0] || null;
}

async function extractMediaSessionless(shortcode, cleanUrl, isDefinitelyVideo) {
  const engines = [
    fromGraphQL(shortcode, cleanUrl, isDefinitelyVideo),
    fromEmbedPage(shortcode, isDefinitelyVideo),
    fromHtmlPage(shortcode, isDefinitelyVideo),
    fromSaveIgFallback(cleanUrl, isDefinitelyVideo)
  ];

  try {
    return await Promise.any(
      engines.map(async (p) => {
        const res = await p;
        if (res && res.length > 0) return res;
        throw new Error("EMPTY");
      })
    );
  } catch {
    return [];
  }
}

async function fromGraphQL(shortcode, cleanUrl, isDefinitelyVideo) {
  const res = await fetchTimeout("https://www.instagram.com/graphql/query", {
    method: "POST",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-IG-App-ID": "936619743392459",
      "X-ASBD-ID": "129477",
      "X-FB-Friendly-Name": "PolarisPostActionLoadPostQueryQuery",
      "Origin": "https://www.instagram.com",
      "Referer": cleanUrl
    },
    body: new URLSearchParams({
      variables: JSON.stringify({
        shortcode,
        fetch_tagged_user_count: null,
        hoisted_comment_id: null,
        hoisted_reply_id: null
      }),
      doc_id: "8845758582119845"
    }).toString()
  });

  if (!res.ok) return [];
  const json = await res.json();
  const media = json?.data?.xdt_shortcode_media;
  if (!media) return [];

  if (media.edge_sidecar_to_children?.edges?.length) {
    const list = [];
    for (const edge of media.edge_sidecar_to_children.edges) {
      const node = edge.node;
      if (!node) continue;
      if (node.is_video || node.__typename === "XDTGraphVideo") {
        const vUrl = node.video_url || node.video_versions?.[0]?.url;
        if (vUrl) list.push({ type: "video", url: vUrl });
      } else if (node.display_url) {
        list.push({ type: "photo", url: node.display_url });
      }
    }
    if (list.length > 0) return list;
  }

  if (media.is_video || media.__typename === "XDTGraphVideo" || isDefinitelyVideo) {
    const vUrl = media.video_url || media.video_versions?.[0]?.url;
    return vUrl ? [{ type: "video", url: vUrl }] : [];
  }

  if (media.display_url) {
    return [{ type: "photo", url: media.display_url }];
  }

  return [];
}

async function fromEmbedPage(shortcode, isDefinitelyVideo) {
  const res = await fetchTimeout(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Accept": "text/html"
    }
  });

  if (!res.ok) return [];
  const html = await res.text();

  const vidMatch =
    html.match(/"video_url"\s*:\s*"([^"]+)"/) ||
    html.match(/src="(https:\/\/[^"]*cdninstagram[^"]*\.mp4[^"]*)"/);

  if (vidMatch && vidMatch[1]) {
    return [{ type: "video", url: unescapeUrl(vidMatch[1]) }];
  }

  if (isDefinitelyVideo) return [];

  const imgMatch = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/);
  if (imgMatch && imgMatch[1]) {
    return [{ type: "photo", url: unescapeUrl(imgMatch[1]) }];
  }

  return [];
}

async function fromHtmlPage(shortcode, isDefinitelyVideo) {
  const targetUrl = isDefinitelyVideo
    ? `https://www.instagram.com/reel/${shortcode}/`
    : `https://www.instagram.com/p/${shortcode}/`;

  const res = await fetchTimeout(targetUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "none"
    }
  });

  if (!res.ok) return [];
  const html = await res.text();

  const versionsMatch = html.match(/"video_versions"\s*:\s*\[([^\]]+)\]/);
  if (versionsMatch && versionsMatch[1]) {
    const bestVid = extractBestVideoFromVersionsBlock(versionsMatch[1]);
    if (bestVid) return [{ type: "video", url: bestVid }];
  }

  const directVidMatch =
    html.match(/"video_url"\s*:\s*"([^"]+)"/) ||
    html.match(/<meta\s+property="og:video"\s+content="([^"]+)"/i);

  if (directVidMatch && directVidMatch[1]) {
    return [{ type: "video", url: unescapeUrl(directVidMatch[1]) }];
  }

  if (isDefinitelyVideo || html.includes('"is_video":true')) {
    return [];
  }

  const imgMatch = html.match(/"display_url"\s*:\s*"([^"]+)"/);
  if (imgMatch && imgMatch[1]) {
    return [{ type: "photo", url: unescapeUrl(imgMatch[1]) }];
  }

  return [];
}

async function fromSaveIgFallback(cleanUrl, isDefinitelyVideo) {
  const res = await fetchTimeout("https://v3.saveig.app/api/ajaxSearch", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      "origin": "https://saveig.app",
      "referer": "https://saveig.app/",
      "user-agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    },
    body: new URLSearchParams({ q: cleanUrl, t: "media", lang: "en" }).toString()
  });

  if (!res.ok) return [];
  const json = await res.json();
  const html = json?.data || "";

  const linkMatches = [...html.matchAll(/href="(https:\/\/[^"]+)"[^>]*title="([^"]*)"/gi)];
  const items = [];

  for (const m of linkMatches) {
    const url = unescapeUrl(m[1]);
    const title = (m[2] || "").toLowerCase();
    if (title.includes("video") || url.includes(".mp4")) {
      items.push({ type: "video", url });
    } else if (!isDefinitelyVideo && (title.includes("photo") || title.includes("image"))) {
      items.push({ type: "photo", url });
    }
  }

  if (items.length > 0) return items;

  const fallbackBtn =
    html.match(/href="(https:\/\/[^"]+)"[^>]*class="[^"]*abutton is-success/i) ||
    html.match(/href="(https:\/\/d\.rapidcdn\.app[^"]+)"/i);

  if (fallbackBtn && fallbackBtn[1]) {
    return [{ type: "video", url: unescapeUrl(fallbackBtn[1]) }];
  }

  return [];
}
