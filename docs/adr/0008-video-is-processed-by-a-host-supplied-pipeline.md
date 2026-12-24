# Video is processed by a host-supplied pipeline, after upload

Status: Accepted — 2026-12-23

Video joins `POST_FORMATS` as [ADR 0004](0004-post-formats-are-a-registry-on-content-type.md)
planned, but unlike audio it cannot be accepted as uploaded. iPhones record
HEVC by default, and Chrome, Edge and Firefox play HEVC only where the device
or operating system supplies a decoder
([MDN](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Video_codecs)).
Playing a phone video everywhere means transcoding it to H.264/AAC MP4, which
takes minutes and a binary (ffmpeg) the engine does not ship. Hosts differ: a
Cloud Run service cannot transcode inside a request, and a self-host may have
no ffmpeg at all. Not every site of a host may offer video, either.

We decided that **the engine owns a video's upload, state and rendering, a
host-supplied `videoPipeline` processes it asynchronously, and the host
chooses which formats each site offers**:

- **Upload.** Video enters only through the chunked upload sessions of
  [ADR 0001](0001-chunked-uploads-through-the-app.md), under its own cap
  (`maxVideoUploadBytes`). A probe reads the container, the video and audio
  codecs, the dimensions with rotation, and the duration. Only rows created
  this way (`role = 'source'`) can back a video post.
- **Processing.** The pipeline's `accept(probe)` may refuse a file with a
  message; `start()` runs once the source row is `processing`. The host
  reports back with `completeVideoProcessing()` or `failVideoProcessing()`.
  Files a pipeline makes (playback file, poster) are `media` rows derived from
  the source, at keys derived from its id and its processing run, deleted
  with it. A video still processing past a deadline, set from a host option
  when processing starts, fails, and a later completion is discarded.
- **Publishing** as video needs the video `ready`.
- **Availability.** A host sets `offeredFormats` per request, in the admin
  context and the admin routes. Video can be offered only with a pipeline.
  Where it isn't offered, a post cannot switch to video and no video can be
  uploaded, but existing video posts stay editable and keep playing.
- **Passthrough.** The engine ships `passthroughVideoPipeline()` for the
  standalone server. It accepts what browsers already play: H.264 (8-bit
  4:2:0) with AAC or no audio in MP4, MOV or M4V, served as `video/mp4`; and
  VP8 or VP9 with Opus, Vorbis or no audio in WebM. Other files are refused
  with a message to export as H.264.

This supersedes two earlier rules. [ADR 0007](0007-first-run-cards-come-from-the-format-registry.md)
offered every registry format on the dashboard and dropped a host's upcoming
entry once the registry had it: now both follow `offeredFormats`. ADR 0001
recorded a 512 MiB ceiling on GCS: assembly now composes in rounds.

## Considered Options

- **Transcode in the engine with ffmpeg**: a binary dependency for every
  install, and a long job inside a request handler. Rejected.
- **Passthrough only**: a phone video would be refused or would play only in
  Safari. Rejected as the only path; kept for hosts without a pipeline.
- **Keep ADR 0007's rule**: a site that cannot process video would offer it.
  Rejected.
- **Keep ADR 0001's ceiling**: 512 MiB is about 8 minutes of iPhone 1080p.
  Rejected.
- **Poster and rendition keys as columns on the source row**: account deletion
  and every other enumeration of a site's files would need the new columns.
  Rejected for derived rows.
- **A synchronous pipeline call**: holds the upload open for a transcode.
  Rejected.

## Consequences

- `media` gains `status`, `failure_reason`, `width`, `height`,
  `source_media_id`, `role`, `processing_run` and `processing_deadline`;
  `page` gains `video_media_id`, withheld from `page_public` like
  `audio_media_id`.
- `MediaStorage` gains a required `putFile`, a streaming upload from disk, and
  `openRead` a byte range that implementations must honour: a breaking change
  for a host that implements it. GCS keeps every part until the final compose
  succeeds, so a failed `complete` can still be retried.
- New published surface: `offeredFormats`, `videoPipeline`,
  `maxVideoUploadBytes`, `videoProcessingLimitMs`, `completeVideoProcessing`,
  `failVideoProcessing`, `mediaStatus`, `videoDerivedKeys`,
  `passthroughVideoPipeline`.
- The legacy single-request `/media/upload` refuses video, as it refuses
  audio.
