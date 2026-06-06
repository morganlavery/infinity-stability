import { createServer } from "node:http";
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { createReadStream, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 3456);
const DATA_DIR = path.join(__dirname, "data");
const TRACKS_DIR = path.join(DATA_DIR, "tracks");
const LIBRARY_PATH = path.join(DATA_DIR, "library.json");
const PUBLIC_DIR = path.join(__dirname, "public");

const AUDIO_MODELS = {
  "stable-audio-3": {
    label: "Stable Audio 3.0",
    description: "Up to six minutes, 26 API credits",
    endpoint: "https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio",
    credits: 26,
    maxDuration: 360,
    defaultDuration: 120,
    defaultSteps: 8,
    defaultCfgScale: 1
  },
  "stable-audio-2.5": {
    label: "Stable Audio 2.5",
    description: "Up to three minutes, 20 API credits",
    endpoint: "https://api.stability.ai/v2beta/audio/stable-audio-2/text-to-audio",
    credits: 20,
    maxDuration: 180,
    defaultDuration: 90,
    defaultSteps: 8,
    defaultCfgScale: 1
  }
};

const MIME_EXTENSIONS = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav"
};

await ensureStorage();

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/config") {
      return sendJson(res, {
        hasApiKey: Boolean(process.env.STABILITY_API_KEY),
        models: AUDIO_MODELS
      });
    }

    if (req.method === "GET" && url.pathname === "/api/tracks") {
      const library = await readLibrary();
      return sendJson(res, library.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }

    if (req.method === "POST" && url.pathname === "/api/generate") {
      return handleGenerate(req, res);
    }

    const trackMatch = url.pathname.match(/^\/api\/tracks\/([^/]+)$/);
    if (trackMatch && req.method === "PATCH") {
      return handleUpdateTrack(req, res, trackMatch[1]);
    }
    if (trackMatch && req.method === "DELETE") {
      return handleDeleteTrack(res, trackMatch[1]);
    }

    return serveStatic(res, url.pathname);
  } catch (error) {
    console.error(error);
    return sendJson(res, { error: error.message || "Unexpected server error" }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`Stable Audio Local Studio running at http://localhost:${PORT}`);
});

async function handleGenerate(req, res) {
  const apiKey = process.env.STABILITY_API_KEY;
  if (!apiKey) {
    return sendJson(res, { error: "Missing STABILITY_API_KEY in .env" }, 400);
  }

  const body = await readJsonBody(req);
  const modelId = body.modelId || "stable-audio-3";
  const model = AUDIO_MODELS[modelId];
  if (!model) {
    return sendJson(res, { error: "Unknown Stable Audio model" }, 400);
  }

  const prompt = String(body.prompt || "").trim();
  if (!prompt) {
    return sendJson(res, { error: "Prompt is required" }, 400);
  }

  const outputFormat = ["mp3", "wav"].includes(body.outputFormat) ? body.outputFormat : "mp3";
  const title = String(body.title || "").trim() || prompt.slice(0, 64) || "Untitled";
  const duration = clampNumber(body.duration, 1, model.maxDuration, model.defaultDuration);
  const steps = clampNumber(body.steps, 1, 100, model.defaultSteps);
  const cfgScale = clampNumber(body.cfgScale, 1, 25, model.defaultCfgScale);
  const seed = clampNumber(body.seed, 0, 4294967294, 0);

  const form = new FormData();
  form.append("prompt", prompt);
  form.append("duration", String(duration));
  form.append("steps", String(steps));
  form.append("cfg_scale", String(cfgScale));
  form.append("seed", String(seed));
  form.append("output_format", outputFormat);

  const stabilityResponse = await fetch(model.endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    },
    body: form
  });

  if (!stabilityResponse.ok) {
    const message = await readErrorMessage(stabilityResponse);
    return sendJson(res, { error: message, status: stabilityResponse.status }, stabilityResponse.status);
  }

  const generation = await resolveAudioResponse(stabilityResponse, apiKey);
  const buffer = generation.buffer;
  const contentType = generation.contentType || `audio/${outputFormat}`;
  const extension = MIME_EXTENSIONS[contentType.split(";")[0]] || outputFormat;
  const createdAt = new Date().toISOString();
  const id = makeId(createdAt, title);
  const filename = `${id}.${extension}`;
  const filePath = path.join(TRACKS_DIR, filename);
  await writeFile(filePath, buffer);

  const track = {
    id,
    title,
    prompt,
    tags: parseTags(body.tags),
    notes: String(body.notes || "").trim(),
    modelId,
    modelLabel: model.label,
    credits: model.credits,
    duration,
    steps,
    cfgScale,
    seed,
    generationId: generation.id,
    outputFormat: extension,
    createdAt,
    file: `/tracks/${filename}`,
    bytes: buffer.length
  };

  const library = await readLibrary();
  library.push(track);
  await writeLibrary(library);
  return sendJson(res, track, 201);
}

async function resolveAudioResponse(response, apiKey) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.startsWith("audio/")) {
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      contentType
    };
  }

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Stability returned ${contentType || "unknown content"} instead of audio.`);
  }

  if (!json.id) {
    throw new Error(json.message || json.error || json.errors?.join(", ") || "Stability did not return an audio result.");
  }

  const result = await pollStabilityResult(json.id, apiKey);
  return {
    ...result,
    id: json.id
  };
}

async function pollStabilityResult(id, apiKey) {
  const resultUrl = `https://api.stability.ai/v2beta/results/${encodeURIComponent(id)}`;
  const deadline = Date.now() + 15 * 60 * 1000;
  let attempt = 0;

  while (Date.now() < deadline) {
    const response = await fetch(resultUrl, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "*/*"
      }
    });

    const contentType = response.headers.get("content-type") || "";
    if (response.ok && contentType.startsWith("audio/")) {
      return {
        buffer: Buffer.from(await response.arrayBuffer()),
        contentType
      };
    }

    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new Error(text || response.statusText);
      }
    }

    if (response.status >= 400 && response.status !== 404) {
      throw new Error(json?.message || json?.error || json?.errors?.join(", ") || response.statusText);
    }

    if (json?.status && ["failed", "error"].includes(String(json.status).toLowerCase())) {
      throw new Error(json.message || json.error || "Stable Audio generation failed.");
    }

    const delayMs = Math.min(30000, 2500 + attempt * 1500);
    await delay(delayMs);
    attempt += 1;
  }

  throw new Error("Stable Audio generation is still processing. Try again with a shorter duration, or check the result later.");
}

async function handleUpdateTrack(req, res, id) {
  const body = await readJsonBody(req);
  const library = await readLibrary();
  const track = library.find((item) => item.id === id);
  if (!track) {
    return sendJson(res, { error: "Track not found" }, 404);
  }

  if (typeof body.title === "string") track.title = body.title.trim() || track.title;
  if (typeof body.notes === "string") track.notes = body.notes.trim();
  if (typeof body.tags === "string" || Array.isArray(body.tags)) track.tags = parseTags(body.tags);

  await writeLibrary(library);
  return sendJson(res, track);
}

async function handleDeleteTrack(res, id) {
  const library = await readLibrary();
  const track = library.find((item) => item.id === id);
  if (!track) {
    return sendJson(res, { error: "Track not found" }, 404);
  }

  const nextLibrary = library.filter((item) => item.id !== id);
  const filename = path.basename(track.file);
  await unlink(path.join(TRACKS_DIR, filename)).catch(() => {});
  await writeLibrary(nextLibrary);
  return sendJson(res, { ok: true });
}

async function serveStatic(res, pathname) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return sendText(res, "Forbidden", 403);
  }

  if (pathname.startsWith("/tracks/")) {
    const trackPath = path.normalize(path.join(TRACKS_DIR, pathname.replace("/tracks/", "")));
    if (!trackPath.startsWith(TRACKS_DIR)) {
      return sendText(res, "Forbidden", 403);
    }
    return streamFile(res, trackPath);
  }

  return streamFile(res, filePath);
}

function streamFile(res, filePath) {
  const stream = createReadStream(filePath);
  stream.on("error", () => sendText(res, "Not found", 404));
  res.setHeader("Content-Type", contentTypeFor(filePath));
  stream.pipe(res);
}

function loadDotEnv(filePath) {
  try {
    const contents = readFileSync(filePath, "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key]) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  } catch {
    // .env is optional; /api/config reports whether the key exists.
  }
}

async function ensureStorage() {
  await mkdir(TRACKS_DIR, { recursive: true });
  try {
    await readFile(LIBRARY_PATH, "utf8");
  } catch {
    await writeLibrary([]);
  }
}

async function readLibrary() {
  return JSON.parse(await readFile(LIBRARY_PATH, "utf8"));
}

async function writeLibrary(library) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(LIBRARY_PATH, JSON.stringify(library, null, 2));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readErrorMessage(response) {
  const text = await response.text();
  try {
    const json = JSON.parse(text);
    return json.message || json.error || JSON.stringify(json);
  } catch {
    return text || response.statusText;
  }
}

function sendJson(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function sendText(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(value);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function parseTags(value) {
  const tags = Array.isArray(value) ? value : String(value || "").split(",");
  return tags.map((tag) => tag.trim()).filter(Boolean);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeId(createdAt, title) {
  const stamp = createdAt.replace(/\D/g, "").slice(0, 14);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  return `${stamp}-${slug || "track"}`;
}

function contentTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return {
    ".html": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".json": "application/json",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".svg": "image/svg+xml"
  }[extension] || "application/octet-stream";
}
