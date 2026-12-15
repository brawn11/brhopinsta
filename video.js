// Vercel Serverless Function: /api/video.js
// يستخرج روابط الفيديو والصور والألبومات من إنستقرام ويعيدها بصيغة JSON نظيفة لبوت تليجرام

export default async function handler(req, res) {
  // تفعيل CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const postUrl =
    req.query?.postUrl ||
    req.query?.url ||
    req.body?.postUrl ||
    req.body?.url;

  if (!postUrl) {
    return res.status(400).json({
      status: "error",
      message: "Missing postUrl parameter. Example: /api/video?postUrl=https://www.instagram.com/reel/XXXX/"
    });
  }

  const codeMatch = String(postUrl).match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (!codeMatch) {
    return res.status(400).json({
      status: "error",
      message: "Invalid Instagram post or reel URL."
    });
  }

  const shortcode = codeMatch[2];
  const cleanUrl = `https://www.instagram.com/reel/${shortcode}/`;
  const sessionId = req.query?.session || process.env.IG_SESSION_ID || "";

  try {
    const items = await extractInstagramMedia(shortcode, cleanUrl, sessionId);

    if (!items || items.length === 0) {
      return res.status(404).json({
        status: "error",
        shortcode,
        message: "Could not extract media. The account may be private or rate-limited."
      });
    }

    const firstVideo = items.find((i) => i.type === "video");
    const firstMedia = firstVideo || items[0];

    return res.status(200).json({
      status: "success",
      shortcode,
      count: items.length,
      items,
      data: {
        videoUrl: firstMedia.url,
        type: firstMedia.type
      }
    });
  } catch (err) {
    return res.status(500).json({
      status: "error",
      shortcode,
      message: err?.message || "Internal extraction error"
    });
  }
}

function shortcodeToMediaId(shortcode) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let mediaId = BigInt(0);
  for (let i = 0; i < shortcode.length; i++) {
    const idx = alphabet.indexOf(shortcode[i]);
    if (idx !== -1) {
      mediaId = mediaId * BigInt(64) + BigInt(idx);
    }
  }
  return mediaId.toString();
}

function unescapeUrl(raw) {
  return raw
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
}

async function extractInstagramMedia(shortcode, cleanUrl, sessionId) {
  // 1. استعلام GraphQL العام (PolarisPostActionLoadPostQueryQuery)
  try {
    const gqlRes = await fetch("https://www.instagram.com/graphql/query", {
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

    if (gqlRes.ok) {
      const gqlJson = await gqlRes.json();
      const media = gqlJson?.data?.xdt_shortcode_media;
      if (media) {
        if (media.edge_sidecar_to_children?.edges?.length) {
          const list = [];
          for (const edge of media.edge_sidecar_to_children.edges) {
            const node = edge.node;
            if (node?.is_video && node?.video_url) {
              list.push({ type: "video", url: node.video_url });
            } else if (node?.display_url) {
              list.push({ type: "photo", url: node.display_url });
            }
          }
          if (list.length > 0) return list;
        }
        if (media.is_video && media.video_url) {
          return [{ type: "video", url: media.video_url }];
        }
        if (media.display_url) {
          return [{ type: "photo", url: media.display_url }];
        }
      }
    }
  } catch {}

  // 2. تحليل حزمة JSON المدمجة داخل HTML الصفحة (data-sjs / video_versions)
  try {
    const pageRes = await fetch(cleanUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none"
      }
    });

    if (pageRes.ok) {
      const html = await pageRes.text();
      const vidMatch =
        html.match(/"video_versions":\[\{"height":\d+,"id":"[^"]+","type":\d+,"url":"([^"]+)"/) ||
        html.match(/"video_url":"([^"]+)"/);

      if (vidMatch && vidMatch[1]) {
        return [{ type: "video", url: unescapeUrl(vidMatch[1]) }];
      }

      const imgMatch = html.match(/"display_url":"([^"]+)"/);
      if (imgMatch && imgMatch[1]) {
        return [{ type: "photo", url: unescapeUrl(imgMatch[1]) }];
      }
    }
  } catch {}

  // 3. واجهة التطبيق الرسمية v1/media/{mediaId}/info/ (في حال توفير IG_SESSION_ID)
  if (sessionId) {
    try {
      const decoded = decodeURIComponent(sessionId.replace(/^sessionid=/, "").replace(/;$/, ""));
      const uidMatch = decoded.match(/^(\d+):/);
      const dsUserId = uidMatch ? uidMatch[1] : "";
      const mediaId = shortcodeToMediaId(shortcode);

      const v1Res = await fetch(`https://i.instagram.com/api/v1/media/${mediaId}/info/`, {
        headers: {
          "User-Agent": "Instagram 275.0.0.27.98 Android (33/13; 420dpi; 1080x2400; samsung; SM-G991B; o1s; exynos2100; en_US; 458229237)",
          "X-IG-App-ID": "936619743392459",
          "Cookie": `sessionid=${decoded}; ds_user_id=${dsUserId};`
        }
      });

      if (v1Res.ok) {
        const v1Json = await v1Res.json();
        const item = v1Json?.items?.[0];
        if (item) {
          if (item.carousel_media?.length) {
            const list = [];
            for (const cm of item.carousel_media) {
              if (cm.video_versions?.[0]?.url) list.push({ type: "video", url: cm.video_versions[0].url });
              else if (cm.image_versions2?.candidates?.[0]?.url) list.push({ type: "photo", url: cm.image_versions2.candidates[0].url });
            }
            if (list.length > 0) return list;
          }
          if (item.video_versions?.[0]?.url) {
            return [{ type: "video", url: item.video_versions[0].url }];
          }
          if (item.image_versions2?.candidates?.[0]?.url) {
            return [{ type: "photo", url: item.image_versions2.candidates[0].url }];
          }
        }
      }
    } catch {}
  }

  // 4. صفحة التضمين الرسمية Embed
  try {
    const embedRes = await fetch(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
      }
    });
    if (embedRes.ok) {
      const html = await embedRes.text();
      const vidMatch =
        html.match(/"video_url":"([^"]+)"/) ||
        html.match(/src="(https:\/\/[^"]*cdninstagram[^"]*\.mp4[^"]*)"/);
      if (vidMatch && vidMatch[1]) {
        return [{ type: "video", url: unescapeUrl(vidMatch[1]) }];
      }
      const imgMatch = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/);
      if (imgMatch && imgMatch[1]) {
        return [{ type: "photo", url: unescapeUrl(imgMatch[1]) }];
      }
    }
  } catch {}

  // 5. محرك احتياطي (SaveIG)
  try {
    const saveRes = await fetch("https://v3.saveig.app/api/ajaxSearch", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "origin": "https://saveig.app",
        "referer": "https://saveig.app/",
        "user-agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
      },
      body: new URLSearchParams({ q: cleanUrl, t: "media", lang: "en" }).toString()
    });
    if (saveRes.ok) {
      const json = await saveRes.json();
      const html = json?.data || "";
      const m =
        html.match(/href="(https:\/\/[^"]+)"[^>]*class="[^"]*abutton is-success/i) ||
        html.match(/href="(https:\/\/d\.rapidcdn\.app[^"]+)"/i);
      if (m && m[1]) {
        return [{ type: "video", url: unescapeUrl(m[1]) }];
      }
    }
  } catch {}

  return [];
}
