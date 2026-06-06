const state = {
  tracks: [],
  models: {},
  query: ""
};

const elements = {
  form: document.querySelector("#generateForm"),
  button: document.querySelector("#generateButton"),
  message: document.querySelector("#formMessage"),
  keyStatus: document.querySelector("#keyStatus"),
  modelSelect: document.querySelector("#modelSelect"),
  trackList: document.querySelector("#trackList"),
  search: document.querySelector("#searchInput"),
  template: document.querySelector("#trackTemplate")
};

init();

async function init() {
  await loadConfig();
  await loadTracks();
  elements.form.addEventListener("submit", generateTrack);
  elements.search.addEventListener("input", () => {
    state.query = elements.search.value.trim().toLowerCase();
    renderTracks();
  });
}

async function loadConfig() {
  const config = await api("/api/config");
  state.models = config.models;

  elements.keyStatus.textContent = config.hasApiKey ? "API key ready" : "Add API key in .env";
  elements.keyStatus.classList.toggle("ready", config.hasApiKey);
  elements.keyStatus.classList.toggle("missing", !config.hasApiKey);

  elements.modelSelect.innerHTML = "";
  for (const [id, model] of Object.entries(config.models)) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = `${model.label} (${model.credits} credits)`;
    elements.modelSelect.append(option);
  }

  elements.modelSelect.addEventListener("change", syncModelDefaults);
  syncModelDefaults();
}

async function loadTracks() {
  state.tracks = await api("/api/tracks");
  renderTracks();
}

function syncModelDefaults() {
  const model = state.models[elements.modelSelect.value];
  if (!model) return;
  elements.form.duration.max = model.maxDuration;
  elements.form.duration.value = Math.min(Number(elements.form.duration.value || model.defaultDuration), model.maxDuration);
  elements.form.steps.value = model.defaultSteps;
  elements.form.cfgScale.value = model.defaultCfgScale;
}

async function generateTrack(event) {
  event.preventDefault();
  setMessage("Generating and waiting for the finished audio. Longer tracks can take several minutes.", false);
  elements.button.disabled = true;

  const data = Object.fromEntries(new FormData(elements.form));
  data.duration = Number(data.duration);
  data.steps = Number(data.steps);
  data.cfgScale = Number(data.cfgScale);
  data.seed = Number(data.seed);

  try {
    const track = await api("/api/generate", {
      method: "POST",
      body: JSON.stringify(data)
    });
    state.tracks.unshift(track);
    renderTracks();
    setMessage("Saved to your local library.", false);
  } catch (error) {
    setMessage(error.message, true);
  } finally {
    elements.button.disabled = false;
  }
}

function renderTracks() {
  elements.trackList.innerHTML = "";
  const tracks = state.tracks.filter(matchesQuery);

  if (!tracks.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.tracks.length ? "No tracks match that search." : "Generated tracks will appear here.";
    elements.trackList.append(empty);
    return;
  }

  for (const track of tracks) {
    const node = elements.template.content.cloneNode(true);
    const title = node.querySelector(".track-title");
    const meta = node.querySelector(".track-meta");
    const audio = node.querySelector("audio");
    const prompt = node.querySelector(".track-prompt");
    const notes = node.querySelector(".track-notes");
    const tags = node.querySelector(".track-tags");
    const download = node.querySelector(".download");
    const save = node.querySelector(".save");
    const del = node.querySelector(".delete");

    title.value = track.title;
    meta.textContent = `${track.modelLabel} | ${track.duration}s | seed ${track.seed || "random"} | ${formatDate(track.createdAt)}`;
    audio.src = track.file;
    prompt.textContent = track.prompt;
    notes.value = track.notes || "";
    tags.value = (track.tags || []).join(", ");
    download.href = track.file;
    download.download = `${track.title}.${track.outputFormat || "mp3"}`;

    save.addEventListener("click", async () => {
      const updated = await api(`/api/tracks/${track.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          title: title.value,
          notes: notes.value,
          tags: tags.value
        })
      });
      Object.assign(track, updated);
      setMessage("Metadata saved.", false);
      renderTracks();
    });

    del.addEventListener("click", async () => {
      if (!confirm(`Delete "${track.title}"?`)) return;
      await api(`/api/tracks/${track.id}`, { method: "DELETE" });
      state.tracks = state.tracks.filter((item) => item.id !== track.id);
      renderTracks();
    });

    elements.trackList.append(node);
  }
}

function matchesQuery(track) {
  if (!state.query) return true;
  return [
    track.title,
    track.prompt,
    track.notes,
    track.modelLabel,
    ...(track.tags || [])
  ].join(" ").toLowerCase().includes(state.query);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "Request failed");
  }
  return payload;
}

function setMessage(text, isError) {
  elements.message.textContent = text;
  elements.message.classList.toggle("error", isError);
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date(value));
}
