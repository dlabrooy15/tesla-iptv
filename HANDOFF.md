# MKV playback handoff

The MKV work is on dev. In the previous short headless test, Marshals S1E1 displayed H.264 picture and scheduled nonzero AC-3 audio; sound was not independently heard. It reached about 23.6 displayed fps with zero reported presentation drops before seeking, and resumed after a seek to 120 seconds. Software decoding uses a libav worker and WebGL YUV rendering; range reads use a 2 MiB cache and prefetch.

Remaining work: investigate WebCodecs acceleration, sustained playback and audio/video synchronization; add FLAC and MPEG-4 Part 2 decoders and test 3 Ninjas and AVI; test HEVC, native MP4, and live TV. The AVI tested previously failed with `Codec not found`; FLAC was unsupported. The drop counter does not count frames never decoded. See the external notes for test evidence and screenshots; never commit credentials.

## Current dev work

The workflow now refuses non-main runs and no longer mutates or pushes source. Its next main build configuration includes FLAC and MPEG-4 Part 2 decoders, but the checked-in dev runtime has not been rebuilt and still lacks them. Movie audio track selection now recognizes FLAC, and WebAudio PCM conversion handles 32-bit FLAC samples as well as the other common FFmpeg sample formats. These changes do not by themselves establish working FLAC or AVI playback.

Next: build the pinned libav runtime with the updated decoder configuration and deploy it with dev; implement and test WebCodecs video with fallback, canvas rendering, seeking and frame cleanup; then measure sync and run the requested playback regressions. Do not promote or run the main workflow without explicit approval.

## Current session

The dev movie path now tries WebCodecs H.264 with the demuxed AVC configuration, preferring hardware and falling back to browser decoding or libav. VideoFrames are uploaded to WebGL and closed; audio remains WebAudio. A headless Chrome Marshals run selected WebCodecs (hardware preference unsupported in that environment), displayed frames and scheduled nonzero AC-3 audio. A runtime rebuild with FLAC, MPEG-4 Part 2 and MP3 is in progress. Validate fallback, seeking, sync and the rebuilt codecs before relying on these paths. No workflow files are changed in this session; the workflow correction is saved outside the repository.

The pinned runtime was rebuilt with FLAC, MPEG-4 Part 2, and MP3. Headless tests with the new runtime displayed 3 Ninjas (H.264/FLAC) and the AVI (MPEG-4/MP3), including after seek; audio and sustained sync still need independent verification. The headless browser did not expose hardware H.264 acceleration. Test on a Tesla in Drive, measure drift and confirm native MP4/live TV regressions. The main workflow remains uncorrected; do not run it until the saved patch is reviewed and applied with suitable authorization.

## Movie pacing update

The movie decoder now orders decoded frames by PTS and presents one per animation frame against the WebAudio output clock, dropping late frames. It buffers more decoded frames and range data and limits WebCodecs decode input. Decoded audio frame timestamps must use the frame's own time base: the AC-3 seek test exposed a different time base from its container stream. VideoFrame output remains WebGL canvas only; movie audio remains WebAudio. Auto chooses WebCodecs with libav fallback, Hardware requests WebCodecs (browser hardware acceleration is not guaranteed), and Software selects libav. The player bar persists the choice and the Stats overlay setting; changing the decoder restarts the current movie at its current position.

Concurrent 65-second headless Marshals runs measured before/after display fps and presentation drops: WebCodecs 23.83/8 to 23.76/12; libav 17.73/381 to 23.87/5. These are load-sensitive, count presentation drops only, and are not Tesla measurements. The old player did not expose an A/V offset. The new scheduler's timestamp-derived offset ranged approximately -12 to +76 ms (WebCodecs) and -12 to +12 ms (libav) in these runs; this is not an independent audible drift measurement. In a separate solo WebCodecs seek test, playback resumed around 129 seconds after seeking to 120 and the last offset was -10 ms; concurrent seek tests showed transient lateness, especially with libav. Verify seek, sustained sync, actual hardware acceleration and Drive behavior in the car.

A local native MP4 sample advanced in headless Chrome. Live native and WASM regression remains unverified: tested public channels did not start. The stable root already served index-D4O6xn61.js before this deployment, rather than the expected index-C6Qu1TRd.js; do not alter the root under the current instructions. Main workflow correction remains outside this session's scope. npm reports two audit vulnerabilities.

## Live WASM audio

Live HLS now selects a supported audio stream and decodes it with libav into the existing WebAudio scheduling clock. ABC East currently advertises AC-3 before AAC Main; the former live player selected AC-3 but only implemented WebCodecs AAC. AAC Main also failed WebCodecs support in headless Chrome. Headless relay playback scheduled nonzero AC-3 buffers and drew frames for ABC East, and scheduled nonzero AAC buffers and drew frames for Fox News. Direct and relayed samples for both channels were byte-identical. These are not listening or Tesla Drive tests; verify actual sound and sync in the car. The stable root remains unchanged and needs a separately approved promotion for this app-side fix.

## Catalog search

Movies and TV Shows now load their full title lists for search from the category screen. A normalized token index is cached in memory and IndexedDB for eight hours; stale entries display immediately while refreshing. Search results are limited to 100 and use the existing playback and episode paths. Only titles in allowed categories are indexed, with adult and 4K title names also excluded. Search clears back to categories. The IndexedDB cache stores no movie playback URLs; account keys are hashed. Run `npx vitest run src/catalog-search.test.ts` for index/filter tests. The existing Tesla Drive and playback validation limitations above still apply.

## HEVC and sync update

Movie playback now derives an HEVC WebCodecs hvc1 configuration from the container's HEVC configuration record and retains libav fallback. The checked-in 4.7 MiB runtime already contains the HEVC decoder. A synthetic 640×360 HEVC/AC-3 Matroska sample played through libav in headless Chrome at 23.8 fps with one presentation drop and 585 nonzero scheduled audio buffers in 16 seconds; WebCodecs HEVC was unavailable in that browser. This does not establish HEVC hardware decoding or Tesla Drive playback.

Concurrent 65-second Marshals measurements showed WebCodecs 20.94 fps / 43 presentation drops and libav 21.18 fps / 26 drops. Scheduled A/V offset averaged -2.9 ms and -1.9 ms, with maximum absolute sampled offsets 104.8 ms and 80.2 ms respectively. These are timestamp-based scheduling measurements, not independently measured audible sync, and concurrent load affected frame rate. Hardware preference does not establish hardware acceleration. ABC East and Fox News live WASM tests on the local dev build drew frames and scheduled nonzero audio; verify actual sound and Drive behavior in the car.
