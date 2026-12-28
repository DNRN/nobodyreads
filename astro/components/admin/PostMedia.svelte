<script lang="ts">
  /**
   * The file a post is made of — an episode's audio, a video — picked from the
   * library or uploaded, shown above the post's text.
   *
   * Files are uploaded through the chunked upload session, not the
   * single-request media upload: they are routinely larger than a hosting
   * platform's request-body cap, and only the session path checks the bytes and
   * records what the post needs to know about them.
   *
   * A video is then processed by the host, which can take minutes. This shows
   * how that is going, and tells the editor what still keeps the post from
   * being published.
   */
  import { onMount } from "svelte";
  import { z } from "zod";
  import { formatDuration } from "nobodyreads/duration";
  import { carriedMedia, postFormat, unreadyMediaMessage } from "nobodyreads/post-formats";
  import { uploadInParts, uploadLimits } from "nobodyreads/upload-client";

  interface Props {
    adminBase: string;
    format: "audio" | "video";
    /** Whether readers can see the post now. */
    live: boolean;
    /** The file the post carries. */
    mediaId: string;
    /** Why the post can't be published with this file yet, or "". */
    problem?: string;
    uploading?: boolean;
  }

  let {
    adminBase,
    format,
    live,
    mediaId = $bindable(),
    problem = $bindable(""),
    uploading = $bindable(false),
  }: Props = $props();

  const WORDS = {
    audio: {
      id: "episode_audio",
      label: "Episode audio",
      button: "Upload audio…",
      accept: "audio/mpeg,audio/mp4,audio/x-m4a,audio/ogg,audio/wav,.mp3,.m4a,.ogg,.wav",
      types: "mp3, m4a, ogg or wav",
      writing: "You can write the show notes while it uploads; publishing waits for the audio.",
      ready: "readers get a player above your show notes.",
    },
    video: {
      id: "post_video",
      label: "Video",
      button: "Upload video…",
      accept: "video/mp4,video/quicktime,video/x-m4v,video/webm,video/x-matroska,.mp4,.mov,.m4v,.webm,.mkv",
      types: "mp4, mov, m4v, webm or mkv",
      writing: "You can write while it uploads; publishing waits for the video.",
      ready: "readers get a player above your text.",
    },
  };
  const words = $derived(WORDS[format]);

  /** How a file is doing. Only the status route knows its poster. */
  const FileState = z.object({
    status: z.enum(["ready", "processing", "failed"]),
    failureReason: z.string().nullable(),
    durationSeconds: z.number().nullable(),
    posterUrl: z.string().nullable().default(null),
  });
  const Item = FileState.extend({
    id: z.string(),
    originalName: z.string(),
    mimeType: z.string(),
    role: z.string().nullable(),
  });

  let items = $state<z.infer<typeof Item>[]>([]);
  /** The largest file per format; undefined until loaded. */
  let limits = $state<Awaited<ReturnType<typeof uploadLimits>>>();
  let loadFailed = $state(false);
  /** The share of the file uploaded, 0 to 1. */
  let progress = $state(0);
  let error = $state("");
  let abort: AbortController | undefined;
  let fileInput: HTMLInputElement | undefined = $state();

  /** The file the author picked, shown here. The post may still carry another. */
  let pickedId = $state(mediaId);

  const file = $derived(items.find((i) => i.id === pickedId));
  const carried = $derived(items.find((i) => i.id === mediaId));
  const waiting = $derived(pickedId !== mediaId);

  $effect(() => {
    problem = (carried && unreadyMediaMessage(carried)) ?? "";
  });

  $effect(() => {
    mediaId = pickedId ? carriedMedia(file, mediaId, live) : "";
  });

  // Asks once for a video's poster, and on until it is done with processing.
  $effect(() => {
    const id = pickedId;
    if (format !== "video" || !items.some((i) => i.id === id)) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    async function check() {
      const res = await fetch(`${adminBase}/media/${id}/status`, { credentials: "same-origin" }).catch(() => null);
      const state = FileState.safeParse(await res?.json().catch(() => null));
      const item = items.find((i) => i.id === id);
      if (stopped || !item) return;
      if (state.success) Object.assign(item, state.data);
      const settled = state.success ? state.data.status !== "processing" : res?.status === 404;
      if (!settled) timer = setTimeout(check, 5000);
    }
    check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  async function load() {
    try {
      const [res, loadedLimits] = await Promise.all([
        fetch(`${adminBase}/media/list`, {
          headers: { Accept: "application/json" },
          credentials: "same-origin",
        }),
        limits ?? uploadLimits(adminBase),
      ]);
      if (!res.ok) throw new Error(`media list ${res.status}`);
      items = z
        .array(Item)
        .parse(await res.json())
        .filter((i) =>
          format === "video"
            ? i.role === "source"
            : i.mimeType.startsWith("audio/") && i.durationSeconds !== null,
        );
      limits = loadedLimits;
      loadFailed = false;
      // Deleted from the library since.
      if (!file) pickedId = "";
    } catch {
      loadFailed = true;
    }
  }

  onMount(load);

  async function onFileChosen(e: Event & { currentTarget: HTMLInputElement }) {
    const chosen = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!chosen) return;
    abort = new AbortController();
    const { signal } = abort;
    progress = 0;
    error = "";
    uploading = true;
    try {
      const { id } = await uploadInParts(chosen, {
        adminBase,
        signal,
        onProgress: (share) => (progress = share),
      });
      pickedId = id;
      await load();
    } catch (err) {
      if (!signal.aborted) error = err instanceof Error ? err.message : "Upload failed";
      // It may be there all the same: the server's answer can get lost.
      await load();
    } finally {
      uploading = false;
    }
  }
</script>

<section class="nbr-field nbr-postmedia" class:is-empty={!pickedId} aria-labelledby={`${words.id}_label`}>
  <div class="nbr-postmedia-head">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={postFormat(format).icon} /></svg>
    <label id={`${words.id}_label`} for={words.id}>{words.label}</label>
  </div>
  <div class="nbr-image-row">
    <select id={words.id} bind:value={pickedId} disabled={uploading}>
      <option value="">Choose from your library…</option>
      {#each items.filter((i) => i.status === "ready" || i.id === pickedId) as { id, originalName, status, durationSeconds } (id)}
        <option value={id}>
          {originalName}{status !== "ready" ? ` · ${status}` : durationSeconds ? ` · ${formatDuration(durationSeconds)}` : ""}
        </option>
      {/each}
    </select>
    {#if uploading}
      <!-- Once everything is sent, the server finishes with or without us. -->
      <button type="button" class="btn btn-sm" disabled={progress === 1} onclick={() => abort?.abort()}>Cancel</button>
    {:else if !limits || limits[format]}
      <button type="button" class="btn btn-sm btn-primary" disabled={!limits} onclick={() => fileInput?.click()}>
        {words.button}
      </button>
    {/if}
    <input bind:this={fileInput} type="file" accept={words.accept} hidden onchange={onFileChosen} />
  </div>

  {#if error}
    <p class="nbr-postmedia-error" role="alert">{error}</p>
  {/if}

  {#if uploading}
    <progress class="nbr-postmedia-progress" max="1" value={progress} aria-label="Upload"></progress>
    <p class="hint">
      {progress < 1 ? `Uploading… ${Math.floor(progress * 100)}%. Keep this tab open.` : "Checking the file…"}
    </p>
  {:else if loadFailed}
    <p class="hint">Could not load your media library. Reload the page to try again.</p>
  {:else if file?.status === "processing"}
    <p class="hint" role="status">
      Processing… This can take a few minutes.
      {waiting
        ? "Your post changes once it's ready. If you close this tab first, choose the video from your library later."
        : "You can keep writing, or close this tab."}
    </p>
  {:else if file?.status === "failed"}
    <p class="nbr-postmedia-error" role="alert">
      {file.failureReason}{waiting ? " Your post hasn't changed." : ""}
    </p>
  {:else if file}
    {#if file.posterUrl}
      <img class="nbr-postmedia-poster" src={file.posterUrl} alt="" />
    {/if}
    <p class="hint" role="status">
      {file.originalName}{file.durationSeconds ? ` · ${formatDuration(file.durationSeconds)}` : ""} — {words.ready}
    </p>
  {:else if limits && !limits[format]}
    <p class="hint">Nothing new can be uploaded here. You can still choose a file from your library.</p>
  {:else if !error}
    <p class="hint">
      {words.types}{limits ? `, up to ${limits[format]}` : ""}. {words.writing} If an upload stops, choose the same file again to continue it.
    </p>
  {/if}
</section>

<style>
  .nbr-postmedia {
    margin: 0 0 1.5rem;
    padding: 16px 18px;
    border: 1px solid var(--nr-border);
    border-radius: 14px;
    background: var(--nr-card);
  }

  .nbr-postmedia.is-empty {
    border-style: dashed;
  }

  .nbr-postmedia-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
    font-weight: 600;
    color: var(--nr-text);
  }

  .nbr-postmedia-head svg {
    width: 18px;
    height: 18px;
    color: var(--nr-accent);
  }

  .nbr-postmedia-progress {
    display: block;
    width: 100%;
    margin-top: 0.5rem;
  }

  .nbr-postmedia-error {
    margin-top: 0.5rem;
    font-size: 13.5px;
    color: var(--nr-danger);
  }

  .nbr-postmedia-poster {
    display: block;
    max-width: 100%;
    max-height: 200px;
    margin-top: 0.75rem;
    border-radius: var(--nr-radius-control);
  }
</style>
