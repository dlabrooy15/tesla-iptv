# MKV playback handoff

The MKV work is on dev. In the previous short headless test, Marshals S1E1 displayed H.264 picture and scheduled nonzero AC-3 audio; sound was not independently heard. It reached about 23.6 displayed fps with zero reported presentation drops before seeking, and resumed after a seek to 120 seconds. Software decoding uses a libav worker and WebGL YUV rendering; range reads use a 2 MiB cache and prefetch.

Remaining work: investigate WebCodecs acceleration, sustained playback and audio/video synchronization; add FLAC and MPEG-4 Part 2 decoders and test 3 Ninjas and AVI; test HEVC, native MP4, and live TV. The AVI tested previously failed with `Codec not found`; FLAC was unsupported. The drop counter does not count frames never decoded. See the external notes for test evidence and screenshots; never commit credentials.

## Current dev work

The workflow now refuses non-main runs and no longer mutates or pushes source. Its next main build configuration includes FLAC and MPEG-4 Part 2 decoders, but the checked-in dev runtime has not been rebuilt and still lacks them. Movie audio track selection now recognizes FLAC, and WebAudio PCM conversion handles 32-bit FLAC samples as well as the other common FFmpeg sample formats. These changes do not by themselves establish working FLAC or AVI playback.

Next: build the pinned libav runtime with the updated decoder configuration and deploy it with dev; implement and test WebCodecs video with fallback, canvas rendering, seeking and frame cleanup; then measure sync and run the requested playback regressions. Do not promote or run the main workflow without explicit approval.

## Current session

The dev movie path now tries WebCodecs H.264 with the demuxed AVC configuration, preferring hardware and falling back to browser decoding or libav. VideoFrames are uploaded to WebGL and closed; audio remains WebAudio. A headless Chrome Marshals run selected WebCodecs (hardware preference unsupported in that environment), displayed frames and scheduled nonzero AC-3 audio. A runtime rebuild with FLAC, MPEG-4 Part 2 and MP3 is in progress. Validate fallback, seeking, sync and the rebuilt codecs before relying on these paths. No workflow files are changed in this session; the workflow correction is saved outside the repository.

The pinned runtime was rebuilt with FLAC, MPEG-4 Part 2, and MP3. Headless tests with the new runtime displayed 3 Ninjas (H.264/FLAC) and the AVI (MPEG-4/MP3), including after seek; audio and sustained sync still need independent verification. The headless browser did not expose hardware H.264 acceleration. Test on a Tesla in Drive, measure drift and confirm native MP4/live TV regressions. The main workflow remains uncorrected; do not run it until the saved patch is reviewed and applied with suitable authorization.
