"use node";

/**
 * ╔══════════════════════════════════════════════════════╗
 * ║              S A U C I E R  (FREE VERSION)           ║
 * ║   dishh's recipe extraction engine                  ║
 * ║   Uses Google Gemini Free API + HTML parsing        ║
 * ║   No paid credits needed!                           ║
 * ╚══════════════════════════════════════════════════════╝
 */

import { v } from "convex/values";
import { action, ActionCtx } from "../_generated/server";
import { api } from "../_generated/api";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

type RecipeData = {
  title?: string;
  description?: string;
  image?: string;
  prepTime?: string;
  cookTime?: string;
  servings?: string;
  ingredients?: string[];
  steps?: string[];
  tags?: string[];
};

const RECIPE_JSON_SCHEMA = `Return a JSON object with these fields:
- title (string, required)
- description (string, optional — 1-2 sentence summary)
- prepTime (string, optional — e.g. "15 minutes")
- cookTime (string, optional — e.g. "30 minutes")
- servings (string, optional — e.g. "4 servings")
- ingredients (array of strings, required — full ingredient strings. Return [] if unknown.)
- steps (array of strings, required — clear step-by-step instructions. Return [] if unknown.)
- tags (array of strings, optional — e.g. ["Italian", "Vegetarian"])

Return ONLY the raw JSON object. No markdown, no explanation.`;

function parseRecipeJson(raw: string): RecipeData {
  try {
    const cleaned = raw.replace(/^```json?\s*/i, "").replace(/```\s*$/, "").trim();
    return JSON.parse(cleaned) as RecipeData;
  } catch {
    return { ingredients: [], steps: [] };
  }
}

function hasUsableRecipe(r: RecipeData): boolean {
  return (r.ingredients?.length ?? 0) >= 2 && (r.steps?.length ?? 0) >= 1;
}

// ── Platform detection ────────────────────────────────────────────────────────

function detectPlatform(url: string): "youtube" | "instagram" | "tiktok" | "image" | "generic" {
  if (/youtube\.com|youtu\.be/i.test(url)) return "youtube";
  if (/instagram\.com/i.test(url)) return "instagram";
  if (/tiktok\.com/i.test(url)) return "tiktok";
  if (/\.(jpg|jpeg|png|webp|gif|bmp|avif)(\?.*)?$/i.test(url)) return "image";
  return "generic";
}

function extractYouTubeId(url: string): string | null {
  const patterns = [
    /[?&]v=([^&#]+)/,
    /youtu\.be\/([^?&#]+)/,
    /youtube\.com\/embed\/([^?&#]+)/,
    /youtube\.com\/shorts\/([^?&#]+)/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ── Gemini API Helper ─────────────────────────────────────────────────────────

async function callGemini(text: string, systemHint: string): Promise<string> {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY not set. Add it to your Convex environment variables.");
  }

  const response = await fetch(GEMINI_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              text: `${systemHint}\n\n${RECIPE_JSON_SCHEMA}\n\nContent to extract from:\n\n${text}`,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 2000,
      },
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Gemini API error: ${response.status} - ${error}`);
  }

  const data = await response.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text_content = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
  return text_content;
}

// ── YouTube: transcript extraction ────────────────────────────────────────────

type YouTubeContent = {
  title: string;
  description: string;
  transcript: string;
  image?: string;
};

async function fetchYouTubeContent(url: string): Promise<YouTubeContent> {
  const videoId = extractYouTubeId(url);
  const thumbFallback = videoId
    ? `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`
    : undefined;

  const response = await fetch(url, {
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept-Language": "en-US,en;q=0.9",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  if (!response.ok) throw new Error(`YouTube fetch failed: ${response.status}`);
  const html = await response.text();

  // Title
  const titleMatch =
    html.match(/<meta property="og:title" content="([^"]*)"/) ||
    html.match(/<title>([^<]*)<\/title>/);
  const title = titleMatch ? titleMatch[1].replace(/ - YouTube$/, "").trim() : "YouTube Recipe";

  // OG image
  const thumbMatch = html.match(/<meta property="og:image" content="([^"]*)"/);
  const image = thumbMatch ? thumbMatch[1] : thumbFallback;

  // Description
  let description = "";
  const ogDescMatch = html.match(/<meta property="og:description" content="([^"]*)"/);
  if (ogDescMatch) description = ogDescMatch[1];

  // Try to extract transcript from ytInitialPlayerResponse
  let transcript = "";
  const playerRespMatch = html.match(/ytInitialPlayerResponse\s*=\s*({.+?});\s*(?:var|const|let|<\/script>)/s);
  if (playerRespMatch) {
    try {
      type CaptionTrack = { baseUrl: string; languageCode: string; kind?: string };
      type PlayerResponse = {
        captions?: {
          playerCaptionsTracklistRenderer?: {
            captionTracks?: CaptionTrack[];
          };
        };
      };
      const playerResp = JSON.parse(playerRespMatch[1]) as PlayerResponse;
      const tracks =
        playerResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];

      const preferred =
        tracks.find((t) => t.languageCode === "en" && t.kind === "asr") ||
        tracks.find((t) => t.languageCode === "en") ||
        tracks[0];

      if (preferred?.baseUrl) {
        const captionResp = await fetch(preferred.baseUrl + "&fmt=json3", {
          headers: { "User-Agent": BROWSER_UA },
        });
        if (captionResp.ok) {
          type CaptionEvent = { segs?: { utf8?: string }[] };
          const captionJson = await captionResp.json() as { events?: CaptionEvent[] };
          const segments: string[] = [];
          for (const event of captionJson.events ?? []) {
            const line = (event.segs ?? []).map((s) => s.utf8 ?? "").join("").trim();
            if (line && line !== "\n") segments.push(line);
          }
          transcript = segments.join(" ").replace(/\s{2,}/g, " ").trim();
        }
      }
    } catch (err) {
      console.error("Transcript extraction error:", err);
    }
  }

  return { title, description, transcript: transcript.slice(0, 20000), image };
}

// ── Instagram: scraping ───────────────────────────────────────────────���───────

type SocialContent = { text: string; image?: string };

async function fetchInstagramContent(url: string): Promise<SocialContent> {
  const mobileUA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";

  const tryFetch = async (ua: string) => {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": ua,
        "Accept-Language": "en-US,en;q=0.9",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: "https://www.instagram.com/",
      },
    });
    if (!resp.ok) throw new Error(`Instagram fetch ${resp.status}`);
    return resp.text();
  };

  let html = "";
  try {
    html = await tryFetch(mobileUA);
  } catch {
    try {
      html = await tryFetch(BROWSER_UA);
    } catch {
      return { text: "", image: undefined };
    }
  }

  const titleMatch = html.match(/<meta property="og:title" content="([^"]*)"/);
  const descMatch = html.match(/<meta property="og:description" content="([^"]*)"/);
  const imageMatch = html.match(/<meta property="og:image" content="([^"]*)"/);

  const title = titleMatch ? titleMatch[1] : "";
  const description = descMatch ? descMatch[1] : "";
  const image = imageMatch ? imageMatch[1] : undefined;

  const text = `Title: ${title}\nCaption: ${description}`.trim().slice(0, 12000);
  return { text, image };
}

async function fetchTikTokContent(url: string): Promise<SocialContent> {
  const resp = await fetch(url, {
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!resp.ok) return { text: "", image: undefined };
  const html = await resp.text();

  const titleMatch = html.match(/<meta property="og:title" content="([^"]*)"/);
  const descMatch = html.match(/<meta property="og:description" content="([^"]*)"/);
  const imageMatch = html.match(/<meta property="og:image" content="([^"]*)"/);

  const title = titleMatch ? titleMatch[1] : "";
  const description = descMatch ? descMatch[1] : "";
  const image = imageMatch ? imageMatch[1] : undefined;

  return {
    text: `Title: ${title}\nDescription: ${description}`.trim().slice(0, 12000),
    image,
  };
}

async function fetchGenericContent(url: string): Promise<SocialContent> {
  const response = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA },
  });
  if (!response.ok) throw new Error(`Page fetch failed: ${response.statusText}`);
  const html = await response.text();

  const imageMatch = html.match(/<meta property="og:image" content="([^"]*)"/);
  const image = imageMatch ? imageMatch[1] : undefined;

  const text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s{2,}/g, " ")
    .slice(0, 12000);

  return { text, image };
}

// ── AI extraction helpers ─────────────────────────────────────────────────────

async function extractFromText(text: string, systemHint: string): Promise<RecipeData> {
  const response = await callGemini(text, systemHint);
  return parseRecipeJson(response);
}

async function inferFromContext(context: string, label: string): Promise<RecipeData> {
  const systemHint = `You are a culinary expert. Based on the available information from a ${label}, infer what dish is being made and generate a complete, realistic recipe. Even if exact measurements aren't visible, use your culinary knowledge to provide accurate amounts.`;
  const response = await callGemini(context.slice(0, 8000), systemHint);
  return parseRecipeJson(response);
}

// ── Save helper ───────────────────────────────────────────────────────────────

type SaveArgs = {
  url: string;
  extracted: RecipeData;
  image?: string;
  defaultTitle: string;
  ctx: ActionCtx;
};

async function saveRecipe({ url, extracted, image, defaultTitle, ctx }: SaveArgs): Promise<string> {
  return ctx.runMutation(api.recipes.queries.saveRecipe, {
    url,
    title: extracted.title ?? defaultTitle,
    description: extracted.description,
    image: extracted.image ?? image,
    prepTime: extracted.prepTime,
    cookTime: extracted.cookTime,
    servings: extracted.servings,
    ingredients: extracted.ingredients ?? [],
    steps: extracted.steps ?? [],
    tags: extracted.tags,
  });
}

// ── Public action ─────────────────────────────────────────────────────────────

export const extractRecipeFromUrl = action({
  args: { url: v.string() },
  handler: async (ctx, { url }): Promise<string> => {
    const platform = detectPlatform(url);

    // ── YouTube ───────────────────────────────────────────────────────────────
    if (platform === "youtube") {
      let content: YouTubeContent | null = null;
      try {
        content = await fetchYouTubeContent(url);
      } catch (err) {
        console.error("YouTube fetch failed:", err);
      }

      const videoId = extractYouTubeId(url);
      const thumbnail = content?.image ?? (videoId ? `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg` : undefined);

      const hasTranscript = (content?.transcript?.length ?? 0) > 100;
      const hasDescription = (content?.description?.length ?? 0) > 30;

      if (hasTranscript) {
        const fullContext = [
          `Title: ${content!.title}`,
          hasDescription ? `Description: ${content!.description}` : "",
          `\n--- FULL VIDEO TRANSCRIPT ---\n${content!.transcript}`,
        ].filter(Boolean).join("\n");

        try {
          const extracted = await extractFromText(
            fullContext,
            "You are a recipe extraction expert. The following is the full spoken transcript of a YouTube cooking video. Extract every ingredient and step the creator mentions."
          );
          if (hasUsableRecipe(extracted)) {
            return saveRecipe({ url, extracted, image: thumbnail, defaultTitle: content!.title, ctx });
          }
        } catch (err) {
          console.error("Transcript extraction error:", err);
        }
      }

      if (hasDescription) {
        const textContext = `Title: ${content!.title}\n\nDescription:\n${content!.description}`;
        try {
          const extracted = await extractFromText(
            textContext,
            "This is from a YouTube cooking video description. Recipes are often listed in the description. Extract all recipe information."
          );
          if (hasUsableRecipe(extracted)) {
            return saveRecipe({ url, extracted, image: thumbnail, defaultTitle: content!.title, ctx });
          }
        } catch { /* fall through */ }
      }

      const fallbackContext = content
        ? `YouTube URL: ${url}\nTitle: ${content.title}\nDescription: ${content.description}\nTranscript snippet: ${content.transcript.slice(0, 3000)}`
        : `YouTube URL: ${url}`;
      const fallback = await inferFromContext(fallbackContext, "YouTube cooking video");
      return saveRecipe({ url, extracted: fallback, image: thumbnail, defaultTitle: "YouTube Recipe", ctx });
    }

    // ── Instagram ─────────────────────────────────────────────────────────────
    if (platform === "instagram") {
      const content = await fetchInstagramContent(url);

      if (content.text.length > 60) {
        try {
          const extracted = await extractFromText(
            content.text,
            "This is from an Instagram reel or post. The recipe or food description may be in the caption. Extract all ingredients and steps."
          );
          if (hasUsableRecipe(extracted)) {
            return saveRecipe({ url, extracted, image: content.image, defaultTitle: "Instagram Recipe", ctx });
          }
        } catch { /* fall through */ }
      }

      const fallback = await inferFromContext(
        `Instagram reel URL: ${url}\n${content.text ? "Caption: " + content.text.slice(0, 4000) : "No caption available."}`,
        "Instagram cooking reel"
      );
      return saveRecipe({ url, extracted: fallback, image: content.image, defaultTitle: "Instagram Recipe", ctx });
    }

    // ── TikTok ──────────────────��─────────────────────────────────────────────
    if (platform === "tiktok") {
      const content = await fetchTikTokContent(url);

      if (content.text.length > 60) {
        try {
          const extracted = await extractFromText(
            content.text,
            "This is from a TikTok cooking video. Extract any recipe information from the title and description."
          );
          if (hasUsableRecipe(extracted)) {
            return saveRecipe({ url, extracted, image: content.image, defaultTitle: "TikTok Recipe", ctx });
          }
        } catch { /* fall through */ }
      }

      const fallback = await inferFromContext(
        `TikTok URL: ${url}\n${content.text ? content.text.slice(0, 4000) : "No description available."}`,
        "TikTok cooking video"
      );
      return saveRecipe({ url, extracted: fallback, image: content.image, defaultTitle: "TikTok Recipe", ctx });
    }

    // ── Generic recipe page ───────────────────────────────────────────────────
    let pageText = "";
    let pageImage: string | undefined;
    try {
      const r = await fetchGenericContent(url);
      pageText = r.text;
      pageImage = r.image;
    } catch { /* fall through */ }

    if (pageText.length > 50) {
      try {
        const extracted = await extractFromText(pageText, "This is from a recipe webpage. Extract all ingredients and cooking steps carefully.");
        if (hasUsableRecipe(extracted)) {
          return saveRecipe({ url, extracted, image: pageImage, defaultTitle: "Recipe", ctx });
        }
      } catch { /* fall through */ }
    }

    const fallback = await inferFromContext(
      pageText.length > 20 ? pageText.slice(0, 6000) : `Recipe page URL: ${url}`,
      "recipe webpage"
    );
    return saveRecipe({ url, extracted: fallback, image: pageImage, defaultTitle: "Recipe", ctx });
  },
});
